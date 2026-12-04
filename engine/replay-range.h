#pragma once

// The replay output retains one reference per encoded packet. Only the selected GOPs are written.
class ReplayRange {
	struct Packet {
		encoder_packet value{};
		explicit Packet(const encoder_packet &packet) { auto source = packet; obs_encoder_packet_ref(&value, &source); }
		Packet(const Packet &packet) : Packet(packet.value) {}
		Packet(Packet &&packet) noexcept : value(packet.value) { packet.value = {}; }
		~Packet() { obs_encoder_packet_release(&value); }
	};
	std::mutex mutex;
	std::deque<Packet> buffered;
	int64_t maxTime = 0;
	uint64_t maxBytes = 0;
	uint64_t bytes = 0;
	size_t keyframes = 0;
	bool frozen = false;

	static bool keyframe(const encoder_packet &packet) { return packet.type == OBS_ENCODER_VIDEO && packet.keyframe; }
	static int64_t micros(int64_t value, AVRational base) { return av_rescale_q(value, base, {1, AV_TIME_BASE}); }

	void push(const encoder_packet &packet)
	{
		std::lock_guard<std::mutex> lock(mutex);
		if (frozen || (!keyframes && !keyframe(packet)))
			return;
		buffered.emplace_back(packet);
		bytes += packet.size;
		keyframes += keyframe(packet);
		while (keyframes > 2 && (bytes > maxBytes || packet.dts_usec - buffered.front().value.dts_usec > maxTime)) {
			do {
				bytes -= buffered.front().value.size;
				keyframes -= keyframe(buffered.front().value);
				buffered.pop_front();
			} while (!keyframe(buffered.front().value));
		}
	}

	static AVStream *stream(AVFormatContext *format, obs_encoder_t *encoder, bool video, bool hdr)
	{
		const std::string codec = obs_encoder_get_codec(encoder);
		const AVCodecID id = codec == "h264" ? AV_CODEC_ID_H264 : codec == "hevc" ? AV_CODEC_ID_HEVC
			: codec == "av1" ? AV_CODEC_ID_AV1 : codec == "aac" ? AV_CODEC_ID_AAC : AV_CODEC_ID_NONE;
		if (id == AV_CODEC_ID_NONE)
			return nullptr;
		uint8_t *extra = nullptr;
		size_t extraSize = 0;
		if (!obs_encoder_get_extra_data(encoder, &extra, &extraSize) || !extraSize || extraSize > INT_MAX - AV_INPUT_BUFFER_PADDING_SIZE)
			return nullptr;
		AVStream *out = avformat_new_stream(format, nullptr);
		if (!out)
			return nullptr;
		AVCodecParameters *par = out->codecpar;
		par->codec_type = video ? AVMEDIA_TYPE_VIDEO : AVMEDIA_TYPE_AUDIO;
		par->codec_id = id;
		par->extradata = (uint8_t *)av_mallocz(extraSize + AV_INPUT_BUFFER_PADDING_SIZE);
		if (!par->extradata)
			return nullptr;
		memcpy(par->extradata, extra, extraSize);
		par->extradata_size = (int)extraSize;
		if (video) {
			par->width = obs_encoder_get_width(encoder);
			par->height = obs_encoder_get_height(encoder);
			if (id == AV_CODEC_ID_HEVC)
				par->codec_tag = MKTAG('h', 'v', 'c', '1');
			par->color_primaries = hdr ? AVCOL_PRI_BT2020 : AVCOL_PRI_BT709;
			par->color_trc = hdr ? AVCOL_TRC_SMPTE2084 : AVCOL_TRC_BT709;
			par->color_space = hdr ? AVCOL_SPC_BT2020_NCL : AVCOL_SPC_BT709;
			par->color_range = AVCOL_RANGE_MPEG;
			out->time_base = {1, 90000};
		} else {
			par->sample_rate = obs_encoder_get_sample_rate(encoder);
			const auto *audio = audio_output_get_info(obs_encoder_audio(encoder));
			av_channel_layout_default(&par->ch_layout, audio ? (int)get_audio_channels(audio->speakers) : 2);
			par->frame_size = (int)obs_encoder_get_frame_size(encoder);
			out->time_base = {1, par->sample_rate};
			av_dict_set(&out->metadata, "handler_name", obs_encoder_get_name(encoder), 0);
		}
		return out;
	}

public:
	void freeze(bool on)
	{
		std::lock_guard<std::mutex> lock(mutex);
		if (frozen && !on) {
			buffered.clear();
			bytes = keyframes = 0;
		}
		frozen = on;
	}

	void configure(int64_t seconds, int64_t megabytes)
	{
		std::lock_guard<std::mutex> lock(mutex);
		maxTime = seconds * AV_TIME_BASE;
		maxBytes = megabytes * 1024 * 1024;
	}

	void clear()
	{
		std::lock_guard<std::mutex> lock(mutex);
		buffered.clear();
		bytes = keyframes = 0;
	}

	// What the buffer holds now: its size, and the time from its first packet to its last.
	void usage(uint64_t &heldBytes, double &seconds)
	{
		std::lock_guard<std::mutex> lock(mutex);
		heldBytes = bytes;
		seconds = buffered.empty() ? 0.0 : (buffered.back().value.dts_usec - buffered.front().value.dts_usec) / 1e6;
	}

	void clearUnlessFrozen()
	{
		std::lock_guard<std::mutex> lock(mutex);
		if (frozen)
			return;
		buffered.clear();
		bytes = keyframes = 0;
	}

	static void packetCallback(void *owner, encoder_packet *packet)
	{
		if (packet)
			static_cast<ReplayRange *>(owner)->push(*packet);
	}

	bool exportTo(const char *path, int64_t seconds, obs_encoder_t *video, const std::vector<obs_encoder_t *> &audio, bool hdr, std::string &error)
	{
		std::vector<Packet> packets;
		{
			std::lock_guard<std::mutex> lock(mutex);
			if (buffered.empty()) {
				error = "The replay buffer is still filling";
				return false;
			}
			auto start = buffered.begin();
			if (seconds > 0) {
				const int64_t bounded = seconds < 1800 ? seconds : 1800;
				const int64_t cutoff = buffered.back().value.dts_usec - bounded * AV_TIME_BASE;
				for (auto it = buffered.rbegin(); it != buffered.rend(); ++it) {
					if (keyframe(it->value) && it->value.dts_usec <= cutoff) {
						start = std::prev(it.base());
						break;
					}
				}
			}
			packets.reserve((size_t)std::distance(start, buffered.end()));
			for (; start != buffered.end(); ++start)
				packets.emplace_back(*start);
		}

		AVFormatContext *format = nullptr;
		int code = avformat_alloc_output_context2(&format, nullptr, "mp4", path);
		if (code < 0 || !format) {
			error = "Could not create the replay muxer";
			return false;
		}
		const bool haveVideo = stream(format, video, true, hdr) != nullptr;
		bool haveAudio = true;
		for (auto encoder : audio)
			haveAudio = haveAudio && stream(format, encoder, false, false) != nullptr;
		if (!haveVideo || !haveAudio) {
			avformat_free_context(format);
			error = "The replay encoder headers are unavailable";
			return false;
		}
		code = avio_open(&format->pb, path, AVIO_FLAG_WRITE);
		if (code >= 0)
			code = avformat_write_header(format, nullptr);
		const auto &first = packets.front().value;
		const int64_t origin = micros(first.pts, {first.timebase_num, first.timebase_den});
		for (const auto &entry : packets) {
			if (code < 0)
				break;
			const auto &in = entry.value;
			if (in.size > INT_MAX) { code = AVERROR(EINVAL); break; }
			const bool isVideo = in.type == OBS_ENCODER_VIDEO;
			const size_t index = isVideo ? 0 : in.track_idx + 1;
			if (index >= format->nb_streams)
				continue;
			AVStream *out = format->streams[index];
			const AVRational base{in.timebase_num, in.timebase_den};
			const int64_t offset = av_rescale_q(origin, {1, AV_TIME_BASE}, out->time_base);
			AVPacket packet{};
			packet.data = in.data;
			packet.size = (int)in.size;
			packet.stream_index = (int)index;
			packet.flags = in.keyframe || !isVideo ? AV_PKT_FLAG_KEY : 0;
			packet.pts = av_rescale_q(in.pts, base, out->time_base) - offset;
			packet.dts = av_rescale_q(in.dts, base, out->time_base) - offset;
			packet.duration = isVideo ? av_rescale_q(1, base, out->time_base) : out->codecpar->frame_size;
			packet.pos = -1;
			code = av_interleaved_write_frame(format, &packet);
		}
		if (code >= 0)
			code = av_write_trailer(format);
		const int closed = avio_closep(&format->pb);
		avformat_free_context(format);
		if (code < 0 || closed < 0) {
			char message[AV_ERROR_MAX_STRING_SIZE];
			av_strerror(code < 0 ? code : closed, message, sizeof(message));
			error = std::string("Could not write replay: ") + message;
			return false;
		}
		return true;
	}
};
