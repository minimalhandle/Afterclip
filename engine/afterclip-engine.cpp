// Afterclip's capture engine: a windowless host for libobs, with no OBS app, Qt or network socket.
// Protocol: one JSON object per line. Commands arrive on stdin and get {"id":N,"ok":bool,...} back on
// stdout, and {"event":...} lines report output changes. When stdin closes, which includes the parent
// dying for any reason, the engine finalizes any recording and exits, so it can never be orphaned.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dxgi.h>
#include <objbase.h>
#include <shellapi.h>
#include <share.h>

#include <obs.h>
#include <obs-audio-controls.h>
#include <graphics/vec4.h>
#include <util/platform.h>
extern "C" {
#include <libavformat/avformat.h>
#include <libavcodec/avcodec.h>
}

#include <algorithm>
#include <array>
#include <atomic>
#include <memory>
#include <tuple>

#include <cstdarg>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "replay-range.h"

namespace {

const char *const MODULES[] = {"image-source", "obs-ffmpeg", "obs-filters", "obs-nvenc", "obs-outputs",
			       "obs-qsv11",    "obs-x264",   "win-capture", "win-dshow", "win-wasapi"};
// Hardware encoders first. Each one only registers on hardware that can run it. Columns: NVIDIA, AMD, Intel, CPU.
const char *const H264_ENCODERS[] = {"obs_nvenc_h264_tex", "h264_texture_amf", "obs_qsv11_v2", "obs_x264"};
const char *const HEVC_ENCODERS[] = {"obs_nvenc_hevc_tex", "h265_texture_amf", "obs_qsv11_hevc", nullptr};
const char *const AV1_ENCODERS[] = {"obs_nvenc_av1_tex", "av1_texture_amf", "obs_qsv11_av1", nullptr};
const size_t ENCODER_COLUMNS = 4;
const char *const SCENE_NAME = "Capture";
const int KEYFRAME_SECONDS = 1;
const int MAIN_AUDIO_KBPS = 320;
const int EXTRA_AUDIO_KBPS = 192;
const int MAX_AUDIO_TRACKS = 6; // What libobs supports, including the main mix.
const int WINDOWS_GRAPHICS_CAPTURE = 2; // win-capture's window_capture method.

std::mutex g_writeLock;
FILE *g_log = nullptr;

obs_scene_t *g_scene = nullptr;
obs_source_t *g_display = nullptr, *g_game = nullptr, *g_card = nullptr, *g_camera = nullptr;
obs_source_t *g_gameWindow = nullptr;
std::vector<obs_source_t *> g_audioSources;
std::vector<obs_source_t *> g_micSources; // The ones the mute key controls. g_audioSources owns them.
std::vector<obs_source_t *> g_sourceByIndex; // By position in the settings list, with null for any that failed.
std::vector<obs_source_t *> g_cleanFilters;
std::vector<obs_source_t *> g_cleanFilterOwners; // The source each filter above sits on.
const int GAME_AUDIO_INDEX = -1;
struct Meter {
	obs_volmeter_t *volmeter = nullptr;
	int index = 0;
	std::atomic<float> peak{-100.0f};
	std::atomic<uint64_t> updatedNs{0};
};
std::vector<std::unique_ptr<Meter>> g_meters;
bool g_metersOn = false;
os_cpu_usage_info_t *g_cpuInfo = nullptr;
std::string g_stagingDir;
obs_source_t *g_gameAudio = nullptr; // Also in g_audioSources, which owns it.
uint32_t g_gameAudioChannel = 0; // The reserved output channel, even when no game is open.
uint32_t g_gameAudioTrackBit = 0;
float g_gameAudioVolume = 1.0f;
std::string g_gameAudioWindow;
obs_sceneitem_t *g_displayItem = nullptr, *g_gameItem = nullptr, *g_cardItem = nullptr, *g_cameraItem = nullptr;
obs_sceneitem_t *g_gameWindowItem = nullptr;
struct CaptureRegion { int x, y, width, height; };
CaptureRegion g_region{};
bool g_regionTick = false;
bool g_isolatedWebcam = false;
bool g_webcamOn = false;
bool g_recordCanPause = false;
obs_view_t *g_webcamView = nullptr;
obs_scene_t *g_webcamScene = nullptr;
obs_source_t *g_privacyCard = nullptr;
// A capture card, such as an Elgato 4K X, recorded instead of the display and game.
obs_source_t *g_captureCard = nullptr;
obs_sceneitem_t *g_captureCardItem = nullptr;
// What carries the card's sound into the mix: the card itself, or the same sound through Windows. Not owned.
obs_source_t *g_cardSound = nullptr;
// Whether the card receives HDR. Apart from g_hdr, as a console can send HDR into an SDR recording or SDR into HDR.
bool g_cardHdr = false;
// Whether the card was asked for 10-bit P010, and whether that sent only black, in which case it isn't asked again
// until capture restarts. When it opened, to give P010 a moment before judging it.
bool g_cardTenBit = false, g_cardTenBitFailed = false;
uint64_t g_cardOpenedAt = 0;
const uint64_t TEN_BIT_GRACE_NS = 5000000000ULL;
const int CARD_AUDIO_INDEX = -2;
obs_sceneitem_t *g_privacyItem = nullptr;
std::atomic<DWORD> g_privatePid{0};
bool g_noMonitorFallback = false;

bool gamePictureReady()
{
	auto ready = [](obs_source_t *source, obs_sceneitem_t *item) {
		return item && obs_sceneitem_visible(item) && obs_source_get_width(source) > 0;
	};
	return ready(g_game, g_gameItem) || ready(g_gameWindow, g_gameWindowItem);
}

void privacyTick(void *, float)
{
	const DWORD target = g_privatePid.load();
	DWORD foreground = 0;
	if (target)
		GetWindowThreadProcessId(GetForegroundWindow(), &foreground);
	const bool block = !gamePictureReady() || (target && foreground != target);
	if (obs_sceneitem_visible(g_privacyItem) != block)
		obs_sceneitem_set_visible(g_privacyItem, block);
}
// Vertical mode: a 9:16 picture, with the game filling it from the middle, below the webcam when that's on.
bool g_vertical = false;
uint32_t g_canvasWidth = 0, g_canvasHeight = 0;
obs_encoder_t *g_video = nullptr;
std::vector<obs_encoder_t *> g_audio; // Index 0 is the main mix. The rest are per-source tracks.
obs_output_t *g_replay = nullptr, *g_record = nullptr;
ReplayRange g_replayRange;
bool g_capturePrivate = false;
uint64_t g_directReplaySaves = 0;
HANDLE g_recordStopped = nullptr;
// Set when a recording ends with an error or can.t be finalized at shutdown. The exit code tells the app, which
// then keeps the file on its list of interrupted recordings.
bool g_recordingIncomplete = false;
// The buffer on disk: a muxer sharing the buffer's encoders that writes short files one after another, so a long
// buffer costs disk writes instead of RAM. The app deletes the files that fall out of the buffer's length.
obs_output_t *g_disk = nullptr;
// Set while the RAM buffer is restarted shorter on purpose, so its stop and start aren't reported as a failure.
std::atomic<bool> g_quietReplayStop{false}, g_quietReplayStart{false};
HANDLE g_replayStopped = nullptr;
// HDR: the picture is 10-bit BT.2100 PQ, which only HEVC and AV1 can carry.
bool g_hdr = false;

void writeLine(obs_data_t *data)
{
	std::lock_guard<std::mutex> lock(g_writeLock);
	const char *json = obs_data_get_json(data);
	std::string line;
	// Jansson pretty-prints, and the protocol is one object per line.
	for (const char *c = json; *c; c++)
		if (*c != '\n' && *c != '\r')
			line += *c;
	line += '\n';
	fwrite(line.data(), 1, line.size(), stdout);
	fflush(stdout);
}

void logHandler(int level, const char *format, va_list args, void *)
{
	if (level > LOG_INFO || !g_log)
		return;
	vfprintf(g_log, format, args);
	fputc('\n', g_log);
	fflush(g_log);
}

void emitOutputEvent(const char *event, bool active, const char *extraKey = nullptr, const char *extra = nullptr,
		     int code = 0)
{
	obs_data_t *d = obs_data_create();
	obs_data_set_string(d, "event", event);
	obs_data_set_bool(d, "active", active);
	obs_data_set_int(d, "code", code);
	if (active && strcmp(event, "record") == 0)
		obs_data_set_bool(d, "canPause", g_recordCanPause);
	if (extraKey)
		obs_data_set_string(d, extraKey, extra ? extra : "");
	writeLine(d);
	obs_data_release(d);
}

void onReplayStart(void *, calldata_t *)
{
	if (!g_quietReplayStart.exchange(false))
		emitOutputEvent("replay", true);
}
void onReplayStop(void *, calldata_t *cd)
{
	// During a privacy pause the frozen pre-pause replay stays, so it can still be saved if the buffer restarts.
	g_replayRange.clearUnlessFrozen();
	SetEvent(g_replayStopped);
	if (!g_quietReplayStop.exchange(false))
		emitOutputEvent("replay", false, nullptr, nullptr, (int)calldata_int(cd, "code"));
}
void onDiskStart(void *, calldata_t *) { emitOutputEvent("disk", true); }
void onDiskStop(void *, calldata_t *cd) { emitOutputEvent("disk", false, nullptr, nullptr, (int)calldata_int(cd, "code")); }
void onDiskFileChanged(void *, calldata_t *cd) { emitOutputEvent("diskFile", true, "path", calldata_string(cd, "next_file")); }
void onRecordStart(void *, calldata_t *) { emitOutputEvent("record", true); }
void onRecordFileChanged(void *, calldata_t *cd) { emitOutputEvent("recordFile", true, "path", calldata_string(cd, "next_file")); }
void onRecordStop(void *, calldata_t *cd)
{
	if (g_webcamView)
		obs_view_set_source(g_webcamView, 0, nullptr);
	const int code = (int)calldata_int(cd, "code");
	if (code != OBS_OUTPUT_SUCCESS)
		g_recordingIncomplete = true;
	emitOutputEvent("record", false, nullptr, nullptr, code);
	SetEvent(g_recordStopped);
}

// Afterclip's beeps play through the speakers, so desktop audio, or a mic near them, would record them. Each is a
// pure tone at a pitch Afterclip chose, so every microphone and desktop source carries a gate that, only while a
// beep plays, cuts a narrow band around that beep's pitches: the player hears the beep, and a clip keeps the rest of
// the sound. Four band-stops in a row, 150 Hz wide, take a 100 ms beep down about 40 dB and remove under 4% of
// other sound for the moment it lasts.
const double TONE_BAND_HZ = 150.0;
const int TONE_SECTIONS_PER_PITCH = 4;
const size_t TONE_MAX_PITCHES = 6;
const uint64_t TONE_LEAD_NS = 50000000ULL;  // Before the beep is asked for, in case the request arrives late.
const uint64_t TONE_TAIL_NS = 400000000ULL; // After it ends, for the time Windows takes to start the sound.
const uint64_t TONE_FADE_NS = 10000000ULL;

struct ToneRequest {
	uint64_t serial = 0, from = 0, to = 0;
	std::vector<double> pitches;
};
std::mutex g_toneLock;
ToneRequest g_tone;
std::vector<obs_source_t *> g_toneGates;
std::vector<obs_source_t *> g_toneGateOwners; // The source each gate above sits on.

struct ToneGate {
	struct Biquad {
		double b0, b1, b2, a1, a2;
	};
	uint64_t serial = 0, from = 0;
	std::vector<double> pitches;
	std::vector<Biquad> sections;
	// Per channel and section: the last two inputs and outputs.
	std::vector<std::array<double, 4>> state[MAX_AUDIO_CHANNELS];
	uint32_t rate = 48000;
};

void *createToneGate(obs_data_t *, obs_source_t *)
{
	auto *gate = new ToneGate();
	const uint32_t rate = audio_output_get_sample_rate(obs_get_audio());
	gate->rate = rate ? rate : 48000;
	return gate;
}

/** A band-stop from the Audio EQ Cookbook. */
ToneGate::Biquad bandStop(double pitch, uint32_t rate)
{
	const double w0 = 2.0 * 3.14159265358979323846 * pitch / rate;
	const double alpha = sin(w0) / (2.0 * (pitch / TONE_BAND_HZ));
	const double a0 = 1.0 + alpha;
	return {1.0 / a0, -2.0 * cos(w0) / a0, 1.0 / a0, -2.0 * cos(w0) / a0, (1.0 - alpha) / a0};
}

/** How much of the filtered signal to use at a moment: all of it while a beep plays, fading in and out. */
double toneMix(uint64_t t, uint64_t from, uint64_t to)
{
	if (!to || t + TONE_FADE_NS <= from || t >= to + TONE_FADE_NS)
		return 0.0;
	if (t < from)
		return 1.0 - (double)(from - t) / TONE_FADE_NS;
	if (t > to)
		return 1.0 - (double)(t - to) / TONE_FADE_NS;
	return 1.0;
}

obs_audio_data *filterToneGate(void *data, obs_audio_data *audio)
{
	auto *gate = static_cast<ToneGate *>(data);
	uint64_t from, to, serial;
	std::vector<double> pitches;
	{
		std::lock_guard<std::mutex> lock(g_toneLock);
		from = g_tone.from;
		to = g_tone.to;
		serial = g_tone.serial;
		if (serial != gate->serial)
			pitches = g_tone.pitches;
	}
	const uint64_t start = audio->timestamp;
	const uint64_t end = start + util_mul_div64(audio->frames, 1000000000ULL, gate->rate);
	if (!to || end + TONE_FADE_NS <= from || start >= to + TONE_FADE_NS)
		return audio;
	// A new beep: the filters start fresh. The lead before it gives them time to settle on the sound around it. A
	// beep that only extends the current one keeps them running, so the sound doesn't jump.
	if (serial != gate->serial && (from != gate->from || pitches != gate->pitches)) {
		gate->serial = serial;
		gate->from = from;
		gate->pitches = pitches;
		gate->sections.clear();
		for (double pitch : pitches)
			for (int i = 0; i < TONE_SECTIONS_PER_PITCH; ++i)
				gate->sections.push_back(bandStop(pitch, gate->rate));
		for (auto &channel : gate->state)
			channel.assign(gate->sections.size(), {0.0, 0.0, 0.0, 0.0});
	}
	gate->serial = serial;
	const size_t channels = (std::min)((size_t)audio_output_get_channels(obs_get_audio()), (size_t)MAX_AUDIO_CHANNELS);
	for (size_t c = 0; c < channels; ++c) {
		auto *samples = reinterpret_cast<float *>(audio->data[c]);
		if (!samples)
			continue;
		for (uint32_t i = 0; i < audio->frames; ++i) {
			double wet = samples[i];
			for (size_t k = 0; k < gate->sections.size(); ++k) {
				const ToneGate::Biquad &n = gate->sections[k];
				std::array<double, 4> &s = gate->state[c][k];
				const double out = n.b0 * wet + n.b1 * s[0] + n.b2 * s[1] - n.a1 * s[2] - n.a2 * s[3];
				s[1] = s[0];
				s[0] = wet;
				s[3] = s[2];
				s[2] = out;
				wet = out;
			}
			const double mix = toneMix(start + util_mul_div64(i, 1000000000ULL, gate->rate), from, to);
			samples[i] = (float)(samples[i] * (1.0 - mix) + wet * mix);
		}
	}
	return audio;
}

void registerToneGate()
{
	obs_source_info info = {};
	info.id = "afterclip_tone_gate";
	info.type = OBS_SOURCE_TYPE_FILTER;
	info.output_flags = OBS_SOURCE_AUDIO;
	info.get_name = [](void *) -> const char * { return "Afterclip Tone Gate"; };
	info.create = createToneGate;
	info.destroy = [](void *data) { delete static_cast<ToneGate *>(data); };
	info.filter_audio = filterToneGate;
	obs_register_source(&info);
}

void addToneGate(obs_source_t *source)
{
	obs_source_t *gate = obs_source_create_private("afterclip_tone_gate", "Tone Gate", nullptr);
	if (!gate)
		return;
	obs_source_filter_add(source, gate);
	g_toneGates.push_back(gate);
	g_toneGateOwners.push_back(source);
}

/** Runs on the command reader, so a beep is hidden even while a long command, such as a clip save, is running. */
void hideOwnTone(const std::string &line)
{
	obs_data_t *c = obs_data_create_from_json(line.c_str());
	if (!c)
		return;
	const uint64_t now = os_gettime_ns();
	const uint64_t length = (uint64_t)((std::max)(0.0, obs_data_get_double(c, "seconds")) * 1e9);
	std::vector<double> pitches;
	obs_data_array_t *list = obs_data_get_array(c, "pitches");
	for (size_t i = 0; list && i < obs_data_array_count(list); ++i) {
		obs_data_t *item = obs_data_array_item(list, i);
		const double pitch = obs_data_get_double(item, "pitch");
		obs_data_release(item);
		if (pitch >= 50.0 && pitch <= 8000.0)
			pitches.push_back(pitch);
	}
	obs_data_array_release(list);
	obs_data_release(c);
	std::lock_guard<std::mutex> lock(g_toneLock);
	// A beep that starts while the last is still covered extends that window and adds its pitches.
	if (now >= g_tone.to) {
		g_tone.from = now - TONE_LEAD_NS;
		g_tone.pitches.clear();
	}
	for (double pitch : pitches)
		if (g_tone.pitches.size() < TONE_MAX_PITCHES &&
		    std::find(g_tone.pitches.begin(), g_tone.pitches.end(), pitch) == g_tone.pitches.end())
			g_tone.pitches.push_back(pitch);
	g_tone.to = (std::max)(g_tone.to, now + length + TONE_TAIL_NS);
	++g_tone.serial;
}

void registerReplayOutput()
{
	obs_output_info info = {};
	info.id = "afterclip_replay";
	info.flags = OBS_OUTPUT_ENCODED | OBS_OUTPUT_AV | OBS_OUTPUT_MULTI_TRACK_AUDIO;
	info.get_name = [](void *) -> const char * { return "Afterclip Replay"; };
	info.create = [](obs_data_t *, obs_output_t *output) -> void * { return output; };
	info.destroy = [](void *) {};
	info.start = [](void *data) {
		auto *output = static_cast<obs_output_t *>(data);
		return obs_output_can_begin_data_capture(output, 0) && obs_output_initialize_encoders(output, 0) &&
		       obs_output_begin_data_capture(output, 0);
	};
	info.stop = [](void *data, uint64_t) { obs_output_end_data_capture(static_cast<obs_output_t *>(data)); };
	info.encoded_packet = [](void *, encoder_packet *packet) { ReplayRange::packetCallback(&g_replayRange, packet); };
	info.encoded_video_codecs = "h264;hevc;av1";
	info.encoded_audio_codecs = "aac";
	obs_register_output(&info);
}

bool loadModules(const std::string &root)
{
	bool any = false;
	for (const char *name : MODULES) {
		const std::string dir = root + "/core/" + name;
		const std::string dll = dir + "/" + name + ".dll";
		const std::string data = dir + "/data";
		obs_module_t *module = nullptr;
		if (obs_open_module(&module, dll.c_str(), data.c_str()) != MODULE_SUCCESS || !obs_init_module(module)) {
			blog(LOG_WARNING, "Could not load module %s", name);
			continue;
		}
		any = true;
	}
	obs_post_load_modules();
	return any;
}

/** Loads just the audio and DirectShow modules, for a short-lived engine that only lists devices. */
bool loadListingModules(const std::string &root)
{
	bool all = true;
	for (const char *name : {"win-dshow", "win-wasapi"}) {
		const std::string dir = root + "/core/" + name;
		obs_module_t *module = nullptr;
		if (obs_open_module(&module, (dir + "/" + name + ".dll").c_str(), (dir + "/data").c_str()) != MODULE_SUCCESS ||
		    !obs_init_module(module))
			all = false;
	}
	obs_post_load_modules();
	return all;
}

void fitToCanvas(obs_sceneitem_t *item, uint32_t width, uint32_t height)
{
	vec2 pos = {};
	vec2 bounds;
	vec2_set(&bounds, (float)width, (float)height);
	obs_sceneitem_set_alignment(item, OBS_ALIGN_LEFT | OBS_ALIGN_TOP);
	obs_sceneitem_set_pos(item, &pos);
	obs_sceneitem_set_bounds_type(item, OBS_BOUNDS_SCALE_INNER);
	obs_sceneitem_set_bounds_alignment(item, OBS_ALIGN_CENTER);
	obs_sceneitem_set_bounds(item, &bounds);
}

/** Fills an area with the middle of a source, cropping what doesn't fit rather than leaving bars. */
void fillArea(obs_sceneitem_t *item, float x, float y, float width, float height)
{
	vec2 pos, bounds;
	vec2_set(&pos, x, y);
	vec2_set(&bounds, width, height);
	obs_sceneitem_set_alignment(item, OBS_ALIGN_LEFT | OBS_ALIGN_TOP);
	obs_sceneitem_set_pos(item, &pos);
	obs_sceneitem_set_bounds_type(item, OBS_BOUNDS_SCALE_OUTER);
	obs_sceneitem_set_bounds_alignment(item, OBS_ALIGN_CENTER);
	obs_sceneitem_set_bounds(item, &bounds);
	obs_sceneitem_set_bounds_crop(item, true);
}

/**
 * Places the game and its monitor. Wide, they fit the whole picture. Vertical, they fill it from the middle,
 * or the space below the webcam while that's showing, so the webcam never covers the game.
 */
void layoutGame(bool cameraShowing)
{
	float top = 0.0f;
	if (g_vertical && cameraShowing && g_cameraItem) {
		vec2 pos, bounds;
		obs_sceneitem_get_pos(g_cameraItem, &pos);
		obs_sceneitem_get_bounds(g_cameraItem, &bounds);
		top = pos.y + bounds.y;
	}
	for (obs_sceneitem_t *item : {g_displayItem, g_gameItem, g_gameWindowItem, g_captureCardItem}) {
		if (!item)
			continue;
		if (g_vertical)
			fillArea(item, 0.0f, top, (float)g_canvasWidth, (float)g_canvasHeight - top);
		else
			fitToCanvas(item, g_canvasWidth, g_canvasHeight);
	}
}

obs_source_t *createSource(const char *kind, const char *name, obs_data_t *settings = nullptr)
{
	return obs_source_create(kind, name, settings, nullptr);
}

bool canCaptureGameWindow()
{
	if (!g_gameWindowItem)
		return false;
	obs_properties_t *props = obs_source_properties(g_gameWindow);
	obs_property_t *methods = props ? obs_properties_get(props, "method") : nullptr;
	bool supported = false;
	for (size_t i = 0; methods && i < obs_property_list_item_count(methods); i++) {
		if (obs_property_list_item_int(methods, i) == WINDOWS_GRAPHICS_CAPTURE) {
			supported = !obs_property_list_item_disabled(methods, i);
			break;
		}
	}
	obs_properties_destroy(props);
	return supported;
}

void aimGamePicture(const char *window, bool preferWindowCapture)
{
	const bool captureWindow = preferWindowCapture && canCaptureGameWindow();
	obs_source_t *source = captureWindow ? g_gameWindow : g_game;
	obs_sceneitem_t *item = captureWindow ? g_gameWindowItem : g_gameItem;
	obs_sceneitem_t *other = captureWindow ? g_gameItem : g_gameWindowItem;
	if (other)
		obs_sceneitem_set_visible(other, false);
	if (!item)
		return;

	obs_data_t *settings = obs_data_create();
	obs_data_set_string(settings, "window", window);
	obs_data_set_int(settings, "priority", 2); // Match by exe if the title changes.
	if (captureWindow) {
		obs_data_set_int(settings, "method", WINDOWS_GRAPHICS_CAPTURE);
		obs_data_set_bool(settings, "client_area", true);
		obs_data_set_bool(settings, "cursor", true);
		obs_data_set_bool(settings, "capture_audio", false);
	} else {
		obs_data_set_string(settings, "capture_mode", "window");
		// Keep the game from copying frames faster than the recording needs them.
		obs_data_set_bool(settings, "limit_framerate", true);
		obs_data_set_bool(settings, "capture_cursor", true);
		obs_data_set_bool(settings, "anti_cheat_hook", true);
	}
	obs_source_update(source, settings);
	obs_data_release(settings);
	obs_sceneitem_set_visible(item, true);
}

/** Aims display capture at the monitor whose origin is x,y, or at the primary monitor when hasOrigin is false. */
bool aimDisplay(bool hasOrigin, int x, int y, std::string &error)
{
	obs_properties_t *props = obs_source_properties(g_display);
	obs_property_t *list = obs_properties_get(props, "monitor_id");
	const size_t count = list ? obs_property_list_item_count(list) : 0;
	const std::string origin = "@ " + std::to_string(x) + "," + std::to_string(y);
	std::string exact, primary, zero, first;
	for (size_t i = 0; i < count; i++) {
		const char *id = obs_property_list_item_string(list, i);
		const char *rawName = obs_property_list_item_name(list, i);
		// OBS lists a placeholder with the id DUMMY. Selecting it records a black picture.
		if (!id || !*id || strcmp(id, "DUMMY") == 0)
			continue;
		const std::string name = rawName ? rawName : "";
		if (first.empty())
			first = id;
		if (hasOrigin && exact.empty() && name.find(origin) != std::string::npos)
			exact = id;
		if (primary.empty() && name.find("Primary") != std::string::npos)
			primary = id;
		if (zero.empty() && name.find("@ 0,0") != std::string::npos)
			zero = id;
	}
	obs_properties_destroy(props);
	const std::string &chosen = !exact.empty() ? exact : !primary.empty() ? primary : !zero.empty() ? zero : first;
	if (chosen.empty()) {
		error = "OBS found no monitor to capture";
		return false;
	}
	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "monitor_id", chosen.c_str());
	obs_source_update(g_display, s);
	obs_data_release(s);
	return true;
}

// Disconnect the whole scene, every independent audio source, and the second camera view.
void setCapturePrivacy(bool enabled)
{
	if (enabled)
		g_replayRange.freeze(true);
	obs_set_output_source(0, enabled ? nullptr : obs_scene_get_source(g_scene));
	for (size_t i = 0; i < g_audioSources.size(); ++i)
		obs_set_output_source((uint32_t)i + 1, enabled ? nullptr : g_audioSources[i]);
	if (g_webcamView && g_record && obs_output_active(g_record))
		obs_view_set_source(g_webcamView, 0, enabled ? nullptr : obs_scene_get_source(g_webcamScene));
	if (!enabled)
		g_replayRange.freeze(false);
	g_capturePrivate = enabled;
}

void updateRegion(void *, float)
{
	const int width = (int)obs_source_get_width(g_display);
	const int height = (int)obs_source_get_height(g_display);
	const int right = width - g_region.x - g_region.width;
	const int bottom = height - g_region.y - g_region.height;
	const bool fits = right >= 0 && bottom >= 0;
	if (fits) {
		obs_sceneitem_crop crop{g_region.x, g_region.y, right, bottom};
		obs_sceneitem_crop current{};
		obs_sceneitem_get_crop(g_displayItem, &current);
		if (current.left != crop.left || current.top != crop.top || current.right != crop.right || current.bottom != crop.bottom)
			obs_sceneitem_set_crop(g_displayItem, &crop);
	}
	if (obs_sceneitem_visible(g_displayItem) != fits)
		obs_sceneitem_set_visible(g_displayItem, fits);
}

/** The class:exe part of an OBS window id, which is title:class:exe with colons in each part encoded. */
std::string windowClassAndExe(const std::string &id)
{
	const size_t colon = id.find(':');
	return colon == std::string::npos ? id : id.substr(colon + 1);
}

/** The window classes OBS treats as shared by many programs, and so matches by title instead of class. */
bool genericWindowClass(const std::string &classAndExe)
{
	std::string lower = classAndExe.substr(0, classAndExe.find(':'));
	std::transform(lower.begin(), lower.end(), lower.begin(), [](unsigned char c) { return (char)tolower(c); });
	return lower.find("chrome") != std::string::npos || lower.find("sdl_app") != std::string::npos;
}

bool addManualTarget(obs_data_t *target, std::string &error)
{
	const bool window = strcmp(obs_data_get_string(target, "kind"), "window") == 0;
	if (g_noMonitorFallback && !window) {
		error = "Choose a window while Capture privacy is enabled";
		return false;
	}
	const char *kind = window ? "window_capture" : "monitor_capture";
	const char *key = window ? "window" : "monitor_id";
	std::string id = obs_data_get_string(target, "id");
	obs_properties_t *props = obs_get_source_properties(kind);
	obs_property_t *choices = props ? obs_properties_get(props, key) : nullptr;
	bool found = false;
	std::string sameProgram;
	for (size_t i = 0; choices && i < obs_property_list_item_count(choices); i++) {
		const char *value = obs_property_list_item_string(choices, i);
		if (!value || id == "DUMMY")
			continue;
		if (id == value) {
			found = true;
			break;
		}
		// A title that changes, such as one with a live frame rate, still finds the same window by class and program.
		if (window && sameProgram.empty() && windowClassAndExe(id) == windowClassAndExe(value))
			sameProgram = value;
	}
	if (!found && !sameProgram.empty()) {
		id = sameProgram;
		found = true;
	}
	if (props)
		obs_properties_destroy(props);
	if (!found) {
		error = "The selected capture target is unavailable. Choose another target in Video settings.";
		return false;
	}
	obs_data_t *settings = obs_data_create();
	obs_data_set_string(settings, key, id.c_str());
	// OBS matches a generic class such as SDL_app by exact title, which a changing title breaks, so those match by program.
	if (window)
		obs_data_set_int(settings, "priority", genericWindowClass(windowClassAndExe(id)) ? 2 : 0);
	g_display = createSource(kind, "Manual capture", settings);
	obs_data_release(settings);
	if (!g_display) {
		error = "Could not open the selected capture target";
		return false;
	}
	g_displayItem = obs_scene_add(g_scene, g_display);
	if (obs_data_t *region = obs_data_get_obj(target, "region")) {
		g_region = {(int)obs_data_get_int(region, "x"), (int)obs_data_get_int(region, "y"),
			(int)obs_data_get_int(region, "width"), (int)obs_data_get_int(region, "height")};
		obs_data_release(region);
		obs_sceneitem_set_visible(g_displayItem, false);
		obs_source_inc_showing(g_display);
		g_regionTick = true;
		obs_add_tick_callback(updateRegion, nullptr);
	}
	return true;
}

/** Turns a p1 (fastest) to p7 (best) preset into each encoder's own terms. Only NVENC has all seven steps. */
obs_data_t *encoderSettings(const char *id, int bitrate, const std::string &preset, bool multipass)
{
	static const char *const X264_PRESETS[] = {"ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"};
	const int step = preset.size() == 2 && preset[1] >= '1' && preset[1] <= '7' ? preset[1] - '1' : 2;
	const char *const coarse = step < 2 ? "speed" : step < 5 ? "balanced" : "quality";

	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "rate_control", "CBR");
	obs_data_set_int(s, "bitrate", bitrate);
	obs_data_set_int(s, "keyint_sec", KEYFRAME_SECONDS);
	if (strstr(id, "nvenc")) {
		obs_data_set_string(s, "preset", preset.c_str());
		obs_data_set_string(s, "tune", "hq");
		obs_data_set_string(s, "multipass", multipass ? "qres" : "disabled");
	} else if (strstr(id, "amf")) {
		obs_data_set_string(s, "preset", coarse);
	} else if (strstr(id, "qsv")) {
		obs_data_set_string(s, "target_usage", coarse);
	} else {
		obs_data_set_string(s, "preset", X264_PRESETS[step]);
	}
	// The replay buffer's muxer reads the MP4 tag from here. Left alone, FFmpeg writes hev1, which iPhones won't play.
	const char *codec = obs_get_encoder_codec(id);
	if (codec && strcmp(codec, "hevc") == 0)
		obs_data_set_int(s, "codec_type", ('h' << 24) | ('v' << 16) | ('c' << 8) | '1');
	return s;
}

bool encoderRegistered(const char *wanted)
{
	const char *id;
	for (size_t i = 0; obs_enum_encoder_types(i, &id); i++)
		if (strcmp(id, wanted) == 0)
			return true;
	return false;
}

/**
 * Tries the chosen encoder and codec first, then that codec on other hardware, then H.264 on anything.
 * A broken driver or an unsupported codec costs quality, not the buffer. Returns the one that started.
 */
const char *startReplayWithEncoder(const std::string &vendor, const std::string &codec, int bitrate, const std::string &preset, bool multipass)
{
	// HDR is 10-bit, which no H.264 encoder here takes, so it falls back to the other 10-bit codec instead.
	const char *const *wanted = codec == "av1" ? AV1_ENCODERS : codec == "hevc" || g_hdr ? HEVC_ENCODERS : H264_ENCODERS;
	const char *const *fallback = g_hdr ? (wanted == AV1_ENCODERS ? HEVC_ENCODERS : AV1_ENCODERS) : H264_ENCODERS;
	const size_t column = vendor == "nvenc" ? 0 : vendor == "amd" ? 1 : vendor == "qsv" ? 2 : vendor == "x264" ? 3 : ENCODER_COLUMNS;

	std::vector<const char *> order;
	const auto add = [&order](const char *id) {
		if (id)
			order.push_back(id);
	};
	if (column < ENCODER_COLUMNS) {
		add(wanted[column]);
		add(fallback[column]);
	}
	for (size_t i = 0; i < ENCODER_COLUMNS; i++)
		add(wanted[i]);
	for (size_t i = 0; i < ENCODER_COLUMNS; i++)
		add(fallback[i]);

	for (const char *id : order) {
		if (!encoderRegistered(id))
			continue;
		obs_data_t *s = encoderSettings(id, bitrate, preset, multipass);
		obs_encoder_t *encoder = obs_video_encoder_create(id, "video", s, nullptr);
		obs_data_release(s);
		if (!encoder)
			continue;
		obs_encoder_set_video(encoder, obs_get_video());
		obs_output_set_video_encoder(g_replay, encoder);
		if (obs_output_start(g_replay)) {
			g_video = encoder;
			return id;
		}
		blog(LOG_WARNING, "Encoder %s could not start: %s", id, obs_output_get_last_error(g_replay));
		obs_output_set_video_encoder(g_replay, nullptr);
		obs_encoder_release(encoder);
	}
	return nullptr;
}

/**
 * Clean Mic: RNNoise takes out steady noise, then a gate closes between words to take out keyboard sound.
 * Both always exist on a mic, and switching them on and off doesn't interrupt recording.
 */
void addCleanMicFilters(obs_source_t *mic, bool enabled)
{
	obs_data_t *suppress = obs_data_create();
	obs_data_set_string(suppress, "method", "rnnoise");
	obs_data_t *gate = obs_data_create();
	// Lower than OBS's -26 dB default, so a quiet mic doesn't lose the start of words.
	obs_data_set_double(gate, "open_threshold", -32.0);
	obs_data_set_double(gate, "close_threshold", -40.0);
	obs_data_set_int(gate, "attack_time", 10);
	obs_data_set_int(gate, "hold_time", 200);
	obs_data_set_int(gate, "release_time", 120);
	for (auto [kind, name, settings] : {std::tuple{"noise_suppress_filter", "Clean Mic Noise", suppress},
					    std::tuple{"noise_gate_filter", "Clean Mic Gate", gate}}) {
		obs_source_t *filter = obs_source_create_private(kind, name, settings);
		obs_data_release(settings);
		if (!filter) {
			blog(LOG_WARNING, "Could not create filter %s", kind);
			continue;
		}
		obs_source_filter_add(mic, filter);
		obs_source_set_enabled(filter, enabled);
		g_cleanFilters.push_back(filter);
		g_cleanFilterOwners.push_back(mic);
	}
}

void onMeter(void *param, const float[MAX_AUDIO_CHANNELS], const float peak[MAX_AUDIO_CHANNELS], const float[MAX_AUDIO_CHANNELS])
{
	Meter *meter = static_cast<Meter *>(param);
	meter->peak.store(peak[0] > peak[1] ? peak[0] : peak[1]);
	meter->updatedNs.store(os_gettime_ns());
}

void addMeter(obs_source_t *source, int index)
{
	auto meter = std::make_unique<Meter>();
	meter->index = index;
	meter->volmeter = obs_volmeter_create(OBS_FADER_LOG);
	obs_volmeter_add_callback(meter->volmeter, onMeter, meter.get());
	obs_volmeter_attach_source(meter->volmeter, source);
	g_meters.push_back(std::move(meter));
}

/** Meters only attach while someone is looking at them, so they cost nothing during play. */
void setMeters(bool on)
{
	if (on == g_metersOn)
		return;
	g_metersOn = on;
	if (!on) {
		for (auto &meter : g_meters) {
			obs_volmeter_remove_callback(meter->volmeter, onMeter, meter.get());
			obs_volmeter_destroy(meter->volmeter);
		}
		g_meters.clear();
		return;
	}
	for (size_t i = 0; i < g_sourceByIndex.size(); i++)
		if (g_sourceByIndex[i])
			addMeter(g_sourceByIndex[i], (int)i);
	if (g_gameAudio)
		addMeter(g_gameAudio, GAME_AUDIO_INDEX);
	if (g_cardSound)
		addMeter(g_cardSound, CARD_AUDIO_INDEX);
}

bool setGameAudio(const std::string &window, bool mix)
{
	if (!g_gameAudioChannel)
		return true;

	auto &source = g_audioSources[g_gameAudioChannel - 1];
	if (window.empty()) {
		if (!source)
			return true;
		const auto meter = std::find_if(g_meters.begin(), g_meters.end(),
						[](const auto &item) { return item->index == GAME_AUDIO_INDEX; });
		if (meter != g_meters.end()) {
			obs_volmeter_remove_callback((*meter)->volmeter, onMeter, meter->get());
			obs_volmeter_destroy((*meter)->volmeter);
			g_meters.erase(meter);
		}
		obs_source_set_audio_mixers(source, 0);
		obs_set_output_source(g_gameAudioChannel, nullptr);
		obs_source_release(source);
		source = g_gameAudio = nullptr;
		g_gameAudioWindow.clear();
		return true;
	}

	const uint32_t mixers = (mix ? 1u : 0u) | g_gameAudioTrackBit;
	if (window == g_gameAudioWindow) {
		obs_source_set_audio_mixers(source, mixers);
		return true;
	}

	obs_data_t *settings = obs_data_create();
	obs_data_set_string(settings, "window", window.c_str());
	obs_data_set_int(settings, "priority", 2); // Match by exe, so a changing title keeps capturing.
	if (source) {
		obs_source_set_audio_mixers(source, mixers);
		obs_source_update(source, settings);
	} else {
		source = createSource("wasapi_process_output_capture", "Game Audio", settings);
		if (source) {
			g_gameAudio = source;
			obs_source_set_audio_mixers(source, mixers);
			obs_source_set_volume(source, g_gameAudioVolume);
			if (!g_capturePrivate)
				obs_set_output_source(g_gameAudioChannel, source);
			if (g_metersOn)
				addMeter(source, GAME_AUDIO_INDEX);
		}
	}
	obs_data_release(settings);
	if (!source)
		return false;
	g_gameAudioWindow = window;
	return true;
}

void addStats(obs_data_t *reply)
{
	video_t *video = obs_get_video();
	obs_data_set_double(reply, "fps", obs_get_active_fps());
	obs_data_set_int(reply, "renderTotal", obs_get_total_frames());
	obs_data_set_int(reply, "renderLagged", obs_get_lagged_frames());
	obs_data_set_int(reply, "encoderTotal", video ? video_output_get_total_frames(video) : 0);
	obs_data_set_int(reply, "encoderSkipped", video ? video_output_get_skipped_frames(video) : 0);
	obs_data_set_double(reply, "cpu", g_cpuInfo ? os_cpu_usage_info_query(g_cpuInfo) : 0.0);
	obs_data_set_int(reply, "memoryMb", (long long)(os_get_proc_resident_size() / (1024 * 1024)));
	obs_data_set_int(reply, "diskFreeMb", (long long)(os_get_free_disk_space(g_stagingDir.c_str()) / (1024 * 1024)));
	IO_COUNTERS io{};
	if (GetProcessIoCounters(GetCurrentProcess(), &io))
		obs_data_set_int(reply, "captureWriteBytes", (long long)io.WriteTransferCount);
	obs_data_set_int(reply, "bufferWriteBytes", g_disk ? (long long)obs_output_get_total_bytes(g_disk) : 0);
	obs_data_set_int(reply, "directReplaySaves", (long long)g_directReplaySaves);
	uint64_t replayBytes = 0;
	double replaySeconds = 0;
	g_replayRange.usage(replayBytes, replaySeconds);
	obs_data_set_int(reply, "replayBytes", (long long)replayBytes);
	obs_data_set_double(reply, "replaySeconds", replaySeconds);
}

/**
 * Creates each configured audio source and routes it. Track 1 is always the main mix, so ordinary players
 * hear everything, and a source with its own track also goes to the next free track. Returns the track count.
 */
int createAudioSources(obs_data_t *c)
{
	int tracks = 1;
	obs_data_array_t *list = obs_data_get_array(c, "audio");
	const size_t count = list ? obs_data_array_count(list) : 0;
	for (size_t i = 0; i < count; i++) {
		obs_data_t *item = obs_data_array_item(list, i);
		const std::string kind = obs_data_get_string(item, "kind");
		const std::string device = obs_data_get_string(item, "device");
		obs_data_t *s = obs_data_create();
		const char *id = "wasapi_output_capture";
		if (kind == "app") {
			id = "wasapi_process_output_capture";
			obs_data_set_string(s, "window", device.c_str());
			obs_data_set_int(s, "priority", 2); // Match by exe, so a changing window title keeps capturing.
		} else {
			if (kind == "input")
				id = "wasapi_input_capture";
			obs_data_set_string(s, "device_id", device.empty() ? "default" : device.c_str());
		}
		const std::string name = "Audio " + std::to_string(i + 1);
		obs_source_t *source = createSource(id, name.c_str(), s);
		obs_data_release(s);
		if (source) {
			uint32_t mixers = obs_data_get_bool(item, "mix") ? 1 : 0;
			if (obs_data_get_bool(item, "ownTrack") && tracks < MAX_AUDIO_TRACKS)
				mixers |= 1u << tracks++;
			obs_source_set_audio_mixers(source, mixers);
			obs_source_set_volume(source, (float)obs_data_get_double(item, "volume"));
			if (obs_data_get_bool(item, "muteKey")) {
				g_micSources.push_back(source);
				obs_source_set_muted(source, obs_data_get_bool(c, "micMuted"));
				addCleanMicFilters(source, obs_data_get_bool(c, "cleanMic"));
			}
			if (kind != "app")
				addToneGate(source);
			g_audioSources.push_back(source);
			obs_set_output_source((uint32_t)g_audioSources.size(), source);
		} else {
			blog(LOG_WARNING, "Could not create audio source %s", name.c_str());
		}
		g_sourceByIndex.push_back(source); // Keeps UI indexes lined up even if one failed.
		obs_data_release(item);
	}
	obs_data_array_release(list);

	// Reserve a track and output channel ahead of time. WASAPI starts looking for the window as soon
	// as its source is created, so wait until the watcher has found a game.
	if (obs_data_get_bool(c, "gameAudio")) {
		if (obs_data_get_bool(c, "gameAudioOwnTrack") && tracks < MAX_AUDIO_TRACKS)
			g_gameAudioTrackBit = 1u << tracks++;
		g_gameAudioVolume = (float)obs_data_get_double(c, "gameAudioVolume");
		g_audioSources.push_back(nullptr);
		g_gameAudioChannel = (uint32_t)g_audioSources.size();
	}
	return tracks;
}

/** Adds one source type's choices to a reply, as an array of {id, name}. */
void listChoices(obs_data_t *reply, const char *key, const char *sourceId, const char *property)
{
	obs_data_array_t *array = obs_data_array_create();
	obs_properties_t *props = obs_get_source_properties(sourceId);
	obs_property_t *list = props ? obs_properties_get(props, property) : nullptr;
	const size_t count = list ? obs_property_list_item_count(list) : 0;
	for (size_t i = 0; i < count; i++) {
		const char *id = obs_property_list_item_string(list, i);
		const char *name = obs_property_list_item_name(list, i);
		if (!id || !*id)
			continue;
		obs_data_t *item = obs_data_create();
		obs_data_set_string(item, "id", id);
		obs_data_set_string(item, "name", name ? name : id);
		obs_data_array_push_back(array, item);
		obs_data_release(item);
	}
	obs_properties_destroy(props);
	obs_data_set_array(reply, key, array);
	obs_data_array_release(array);
}

// DirectShow's NV12, the uncompressed format cards send by choice. Sizes and rates only on offer as MJPEG, such as
// the 4K X's 4K at 120 fps, would cost the CPU decoding them, so they don't count.
const long long DSHOW_NV12 = 201;

/**
 * The sizes a capture card sends, each with the highest frame rate it sends at that size, as a list of
 * {width, height, fps}. Read from a closed copy, so it works while the card is being recorded. It takes about a
 * second for each size, so it never runs in the engine that's capturing.
 */
obs_data_array_t *cardModes(const char *device)
{
	obs_data_array_t *modes = obs_data_array_create();
	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "video_device_id", device);
	obs_data_set_bool(s, "active", false);
	obs_source_t *probe = obs_source_create_private("dshow_input", "Capture card sizes", s);
	if (!probe) {
		obs_data_release(s);
		return modes;
	}
	obs_properties_t *props = obs_source_properties(probe);
	obs_property_t *list = props ? obs_properties_get(props, "resolution") : nullptr;
	std::vector<std::string> sizes;
	for (size_t i = 0, n = list ? obs_property_list_item_count(list) : 0; i < n; i++)
		if (const char *value = obs_property_list_item_string(list, i))
			sizes.push_back(value);
	obs_properties_destroy(props);
	for (const std::string &size : sizes) {
		int w = 0, h = 0;
		// Only 16:9, the shape the app offers, as each size takes about a second to read.
		if (sscanf(size.c_str(), "%dx%d", &w, &h) != 2 || w <= 0 || h <= 0 || (long long)w * 9 != (long long)h * 16)
			continue;
		obs_data_set_int(s, "res_type", 1);
		obs_data_set_string(s, "resolution", size.c_str());
		obs_data_set_int(s, "video_format", DSHOW_NV12);
		obs_data_set_int(s, "frame_interval", 0);
		obs_source_update(probe, s);
		props = obs_source_properties(probe);
		list = props ? obs_properties_get(props, "frame_interval") : nullptr;
		long long shortest = 0;
		for (size_t i = 0, n = list ? obs_property_list_item_count(list) : 0; i < n; i++) {
			const long long interval = obs_property_list_item_int(list, i);
			// Disabled entries are the current choice when it isn't on offer, not a real rate.
			if (interval > 0 && !obs_property_list_item_disabled(list, i) && (!shortest || interval < shortest))
				shortest = interval;
		}
		obs_properties_destroy(props);
		if (!shortest)
			continue;
		obs_data_t *mode = obs_data_create();
		obs_data_set_int(mode, "width", w);
		obs_data_set_int(mode, "height", h);
		obs_data_set_double(mode, "fps", 10000000.0 / shortest);
		obs_data_array_push_back(modes, mode);
		obs_data_release(mode);
	}
	obs_source_release(probe);
	obs_data_release(s);
	return modes;
}

/**
 * Opens or closes a DirectShow device. Its "active" setting is only read when the source is made: an update
 * with it off reopens the device, and one with it on does nothing while closed. The activate call does both.
 */
void setDeviceOpen(obs_source_t *source, bool open)
{
	calldata_t cd;
	calldata_init(&cd);
	calldata_set_bool(&cd, "active", open);
	proc_handler_call(obs_source_get_proc_handler(source), "activate", &cd);
	calldata_free(&cd);
}

/**
 * Switches the webcam on or off without restarting anything. Off also lets go of the device, so its light
 * goes out. Returns false if no webcam was set up when capture started.
 */
bool showCamera(bool on)
{
	if (!g_camera || !g_cameraItem)
		return false;
	g_webcamOn = on;
	obs_sceneitem_set_visible(g_cameraItem, on && !g_isolatedWebcam);
	layoutGame(on && !g_isolatedWebcam);
	if (strcmp(obs_source_get_id(g_camera), "dshow_input") == 0)
		setDeviceOpen(g_camera, on);
	blog(LOG_INFO, "Webcam %s", on ? "on" : "off");
	return true;
}

/**
 * Puts the webcam on top of everything, filling its box exactly. Anything that doesn't fit the box is
 * cropped off, so the box is exactly what a vertical copy can cut out later. The tests use a colour card.
 */
void addCamera(obs_data_t *camera, bool testPattern)
{
	const std::string device = obs_data_get_string(camera, "device");
	const bool on = obs_data_get_bool(camera, "on");
	if (testPattern && device == "test") {
		obs_data_t *s = obs_data_create();
		obs_data_set_int(s, "color", 0xffd03cf0);
		obs_data_set_int(s, "width", 640);
		obs_data_set_int(s, "height", 480);
		g_camera = createSource("color_source_v3", "Test Camera", s);
		obs_data_release(s);
	} else {
		obs_data_t *s = obs_data_create();
		obs_data_set_string(s, "video_device_id", device.c_str());
		obs_data_set_bool(s, "active", on);
		obs_data_set_bool(s, "deactivate_when_not_showing", false);
		obs_data_set_int(s, "res_type", 0); // The camera's own preferred size.
		g_camera = createSource("dshow_input", "Webcam", s);
		obs_data_release(s);
	}
	if (!g_camera) {
		blog(LOG_WARNING, "Could not create the webcam");
		return;
	}
	// Only the picture: a webcam's microphone would be recorded twice alongside the real mic.
	obs_source_set_audio_mixers(g_camera, 0);
	obs_source_set_muted(g_camera, true);
	g_cameraItem = obs_scene_add(g_scene, g_camera);
	vec2 pos, bounds;
	vec2_set(&pos, (float)obs_data_get_int(camera, "x"), (float)obs_data_get_int(camera, "y"));
	vec2_set(&bounds, (float)obs_data_get_int(camera, "width"), (float)obs_data_get_int(camera, "height"));
	obs_sceneitem_set_alignment(g_cameraItem, OBS_ALIGN_LEFT | OBS_ALIGN_TOP);
	obs_sceneitem_set_pos(g_cameraItem, &pos);
	obs_sceneitem_set_bounds_type(g_cameraItem, OBS_BOUNDS_SCALE_OUTER);
	obs_sceneitem_set_bounds_alignment(g_cameraItem, OBS_ALIGN_CENTER);
	obs_sceneitem_set_bounds(g_cameraItem, &bounds);
	obs_sceneitem_set_bounds_crop(g_cameraItem, true);
	obs_sceneitem_set_visible(g_cameraItem, on && !g_isolatedWebcam);
}

/**
 * Chooses the card's largest picture that fits the canvas, at the frame rate nearest the canvas's, and puts
 * them in its settings. A card lists what it can send for the signal coming in, so this is read from the card
 * rather than assumed. An HDR signal is marked Rec. 2100 PQ, and SDR Rec. 709: the 4K X sends HDR as PQ in 8-bit
 * NV12 too, which looks grey and washed out when read as SDR. The colour space is the console's, not the
 * recording's: libobs turns one into the other. With `tenBit` it asks for 10-bit P010 if the card sends it at that
 * size, and otherwise the card chooses the format. Returns whether it asked for P010. It asks a closed copy, because
 * each change to an open card reopens it, which takes seconds.
 */
bool tuneCaptureCard(obs_data_t *settings, uint32_t width, uint32_t height, uint32_t fps, bool hdr, bool tenBit)
{
	obs_data_set_string(settings, "color_space", hdr ? "2100PQ" : "709");
	obs_data_set_int(settings, "video_format", 0); // The card's choice.
	obs_data_t *closed = obs_data_create();
	obs_data_apply(closed, settings);
	obs_data_set_bool(closed, "active", false);
	obs_source_t *probe = obs_source_create_private("dshow_input", "Capture card check", closed);
	if (!probe) {
		obs_data_release(closed);
		return false;
	}
	obs_properties_t *props = obs_source_properties(probe);
	obs_property_t *list = props ? obs_properties_get(props, "resolution") : nullptr;
	const size_t count = list ? obs_property_list_item_count(list) : 0;
	std::string best, largest;
	long long bestArea = 0, largestArea = 0;
	for (size_t i = 0; i < count; i++) {
		const char *value = obs_property_list_item_string(list, i);
		int w = 0, h = 0;
		if (!value || sscanf(value, "%dx%d", &w, &h) != 2 || w <= 0 || h <= 0)
			continue;
		const long long area = (long long)w * h;
		if ((uint32_t)w <= width && (uint32_t)h <= height && area > bestArea) {
			best = value;
			bestArea = area;
		}
		if (area > largestArea) {
			largest = value;
			largestArea = area;
		}
	}
	obs_properties_destroy(props);
	if (best.empty())
		best = largest; // Bigger than the canvas, so it's scaled down.
	if (best.empty()) {
		blog(LOG_WARNING, "The capture card listed no sizes, so it sends its own choice");
		obs_source_release(probe);
		obs_data_release(closed);
		return false;
	}

	// The formats on offer depend on the size, and the frame rates on both, so they're read in that order. Any
	// format and the Highest rate list everything at the size, whatever was chosen last time.
	obs_data_set_int(closed, "res_type", 1);
	obs_data_set_string(closed, "resolution", best.c_str());
	obs_data_set_int(closed, "video_format", 0);
	obs_data_set_int(closed, "frame_interval", 0);
	obs_source_update(probe, closed);
	props = obs_source_properties(probe);
	// 10-bit P010 keeps HDR's smooth gradients, where 8-bit can band. Only if it's on offer at this size, and then
	// the frame rates are the ones the card sends it at.
	long long format = 0;
	obs_property_t *formats = tenBit && props ? obs_properties_get(props, "video_format") : nullptr;
	for (size_t i = 0, n = formats ? obs_property_list_item_count(formats) : 0; i < n; i++) {
		const char *name = obs_property_list_item_name(formats, i);
		if (name && strstr(name, "P010") && !obs_property_list_item_disabled(formats, i))
			format = obs_property_list_item_int(formats, i);
	}
	if (format) {
		obs_properties_destroy(props);
		obs_data_set_int(closed, "video_format", format);
		obs_source_update(probe, closed);
		props = obs_source_properties(probe);
	}
	list = props ? obs_properties_get(props, "frame_interval") : nullptr;
	const long long wanted = 10000000LL / (fps ? fps : 60);
	long long interval = -1; // Match the canvas, if the card lists nothing better.
	long long nearest = LLONG_MAX;
	for (size_t i = 0, n = list ? obs_property_list_item_count(list) : 0; i < n; i++) {
		const long long value = obs_property_list_item_int(list, i);
		if (value <= 0) // Match output and Highest, which aren't real rates.
			continue;
		const long long distance = value > wanted ? value - wanted : wanted - value;
		if (distance < nearest) {
			nearest = distance;
			interval = value;
		}
	}
	obs_properties_destroy(props);
	obs_source_release(probe);
	obs_data_release(closed);

	obs_data_set_int(settings, "res_type", 1); // Custom, so the size and frame rate below apply.
	obs_data_set_string(settings, "resolution", best.c_str());
	obs_data_set_int(settings, "frame_interval", interval);
	obs_data_set_int(settings, "video_format", format);
	blog(LOG_INFO, "Capture card at %s, frame interval %lld, %s%s", best.c_str(), interval, hdr ? "HDR" : "SDR",
	     format ? ", 10-bit" : "");
	return format != 0;
}

// Whether the capture card shows a real picture, or only one that is plain and still, such as an Elgato's own
// "NO SIGNAL" screen while the console is off. A small copy of the card's picture is judged a few times a second.
// It's big enough to catch white text, for the HDR check below.
const uint32_t PROBE_WIDTH = 160, PROBE_HEIGHT = 90;
const uint64_t PROBE_FAST_NS = 250000000ULL;
const uint64_t PROBE_STEADY_NS = 1000000000ULL;
// Plain: this share of the picture within this much brightness of its middle value. The NO SIGNAL text and logo
// cover about 2% of it.
const double PLAIN_SHARE = 0.9;
const int PLAIN_RANGE = 12;
// Still: the average change in brightness since the last copy, out of 255.
const double STILL_CHANGE = 2.0;
gs_texrender_t *g_probeRender = nullptr;
gs_stagesurf_t *g_probeStage = nullptr;
bool g_probeStaged = false;
uint64_t g_lastProbeNs = 0;
std::vector<uint8_t> g_probeLast; // Only touched on the graphics thread.
std::atomic<bool> g_cardBlank{false}, g_cardProbed{false};
// HDR read as SDR never gets near white: SDR white sits at about 58% in PQ, and full white would be 10,000 nits.
// An SDR picture almost always has some white, such as a HUD or menu, so a moving picture that never has any
// suggests the console sends HDR. These count only copies that move, and start again when the card reopens.
std::atomic<int> g_cardBrightest{0};
std::atomic<uint64_t> g_cardMovingNs{0};

void judgeProbe(const uint8_t *data, uint32_t linesize, uint64_t interval)
{
	const size_t count = (size_t)PROBE_WIDTH * PROBE_HEIGHT;
	std::vector<uint8_t> luma(count);
	size_t histogram[256] = {};
	for (uint32_t y = 0; y < PROBE_HEIGHT; y++) {
		const uint8_t *p = data + (size_t)y * linesize;
		for (uint32_t x = 0; x < PROBE_WIDTH; x++, p += 4) {
			const uint8_t l = (uint8_t)((p[0] * 54 + p[1] * 183 + p[2] * 19) >> 8);
			luma[(size_t)y * PROBE_WIDTH + x] = l;
			histogram[l]++;
		}
	}
	int middle = 0;
	for (size_t seen = 0; middle < 255 && (seen += histogram[middle]) < count / 2;)
		middle++;
	// Not "near", which windows.h defines away.
	size_t alike = 0;
	for (int l = middle - PLAIN_RANGE; l <= middle + PLAIN_RANGE; l++)
		if (l >= 0 && l <= 255)
			alike += histogram[l];
	const bool plain = alike >= count * PLAIN_SHARE;
	bool still = false;
	if (g_probeLast.size() == count) {
		uint64_t change = 0;
		for (size_t i = 0; i < count; i++)
			change += (uint64_t)std::abs((int)luma[i] - (int)g_probeLast[i]);
		still = (double)change / count <= STILL_CHANGE;
	}
	if (!plain && !still && g_probeLast.size() == count) {
		int brightest = 255;
		while (brightest > 0 && !histogram[brightest])
			brightest--;
		if (brightest > g_cardBrightest)
			g_cardBrightest = brightest;
		g_cardMovingNs.fetch_add(interval, std::memory_order_relaxed);
	}
	g_probeLast.swap(luma);
	g_cardBlank = plain && still;
	g_cardProbed = true;
}

// A larger copy for the panel's preview, made only while the panel asks for one. Its pixels are RGBA, top row first.
const uint32_t PREVIEW_WIDTH = 320, PREVIEW_HEIGHT = 180;
const uint64_t PREVIEW_KEEP_NS = 3000000000ULL;
gs_texrender_t *g_previewRender = nullptr;
gs_stagesurf_t *g_previewStage = nullptr;
bool g_previewStaged = false;
std::atomic<uint64_t> g_previewWantedUntil{0};
std::mutex g_previewMutex;
std::vector<uint8_t> g_previewPixels; // Guarded by g_previewMutex.

/** Draws the card's picture into a small texture and stages it, to be read on the next call. */
void stageCard(gs_texrender_t *render, gs_stagesurf_t *stage, uint32_t width, uint32_t height, uint32_t cx, uint32_t cy)
{
	gs_texrender_reset(render);
	if (!gs_texrender_begin_with_color_space(render, width, height, GS_CS_SRGB))
		return;
	vec4 clear;
	vec4_zero(&clear);
	gs_clear(GS_CLEAR_COLOR, &clear, 0.0f, 0);
	gs_ortho(0.0f, (float)cx, 0.0f, (float)cy, -100.0f, 100.0f);
	gs_blend_state_push();
	gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
	obs_source_video_render(g_captureCard);
	gs_blend_state_pop();
	gs_texrender_end(render);
	gs_stage_texture(stage, gs_texrender_get_texture(render));
}

/** Runs on the graphics thread after each frame. Reads the copies staged last time, so the GPU never waits. */
void probeCard(void *)
{
	if (!g_captureCard)
		return;
	const uint64_t now = os_gettime_ns();
	const bool preview = now < g_previewWantedUntil;
	const bool seekingPicture = !g_cardProbed || g_cardBlank;
	const uint64_t elapsed = now - g_lastProbeNs;
	if (elapsed < (seekingPicture || preview ? PROBE_FAST_NS : PROBE_STEADY_NS))
		return;
	g_lastProbeNs = now;
	const uint32_t cx = obs_source_get_width(g_captureCard), cy = obs_source_get_height(g_captureCard);
	if (!cx || !cy)
		return;
	if (!g_probeRender) {
		g_probeRender = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
		g_probeStage = gs_stagesurface_create(PROBE_WIDTH, PROBE_HEIGHT, GS_RGBA);
	}
	if (g_probeStaged) {
		uint8_t *data = nullptr;
		uint32_t linesize = 0;
		if (gs_stagesurface_map(g_probeStage, &data, &linesize)) {
			judgeProbe(data, linesize, (std::min)(elapsed, PROBE_STEADY_NS));
			gs_stagesurface_unmap(g_probeStage);
		}
		g_probeStaged = false;
	}
	stageCard(g_probeRender, g_probeStage, PROBE_WIDTH, PROBE_HEIGHT, cx, cy);
	g_probeStaged = true;

	if (g_previewStaged) {
		uint8_t *data = nullptr;
		uint32_t linesize = 0;
		if (gs_stagesurface_map(g_previewStage, &data, &linesize)) {
			std::lock_guard<std::mutex> lock(g_previewMutex);
			g_previewPixels.resize((size_t)PREVIEW_WIDTH * PREVIEW_HEIGHT * 4);
			for (uint32_t y = 0; y < PREVIEW_HEIGHT; y++)
				memcpy(&g_previewPixels[(size_t)y * PREVIEW_WIDTH * 4], data + (size_t)y * linesize, PREVIEW_WIDTH * 4);
			gs_stagesurface_unmap(g_previewStage);
		}
		g_previewStaged = false;
	}
	if (preview) {
		if (!g_previewRender) {
			g_previewRender = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
			g_previewStage = gs_stagesurface_create(PREVIEW_WIDTH, PREVIEW_HEIGHT, GS_RGBA);
		}
		stageCard(g_previewRender, g_previewStage, PREVIEW_WIDTH, PREVIEW_HEIGHT, cx, cy);
		g_previewStaged = true;
	}
}

/** Standard base64, for sending pixels in a JSON reply. */
std::string base64(const uint8_t *data, size_t size)
{
	static const char *const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	std::string out;
	out.reserve((size + 2) / 3 * 4);
	for (size_t i = 0; i < size; i += 3) {
		const uint32_t n = (uint32_t)data[i] << 16 | (i + 1 < size ? (uint32_t)data[i + 1] << 8 : 0) | (i + 2 < size ? data[i + 2] : 0);
		out += ALPHABET[n >> 18 & 63];
		out += ALPHABET[n >> 12 & 63];
		out += i + 1 < size ? ALPHABET[n >> 6 & 63] : '=';
		out += i + 2 < size ? ALPHABET[n & 63] : '=';
	}
	return out;
}

/**
 * The newest preview of the card's picture, and asks for more for the next few seconds. The first call has none
 * yet, as a copy takes a few frames.
 */
void cardPreview(obs_data_t *reply)
{
	g_previewWantedUntil = os_gettime_ns() + PREVIEW_KEEP_NS;
	std::lock_guard<std::mutex> lock(g_previewMutex);
	if (g_previewPixels.empty())
		return;
	obs_data_set_int(reply, "width", PREVIEW_WIDTH);
	obs_data_set_int(reply, "height", PREVIEW_HEIGHT);
	obs_data_set_string(reply, "rgba", base64(g_previewPixels.data(), g_previewPixels.size()).c_str());
}

/** Records a capture card's picture, filling the canvas, and its sound in the main mix. */
bool addCaptureCard(obs_data_t *card, uint32_t width, uint32_t height, uint32_t fps, std::string &error)
{
	const std::string device = obs_data_get_string(card, "device");
	const std::string audio = obs_data_get_string(card, "audio");
	// The same sound as Windows records it, when it lists the card's audio device: at Windows' own rate, such as
	// 48 kHz like the rest of the mix, where DirectShow gives 44.1 kHz, which then has to be resampled.
	const std::string sound = audio.empty() ? "" : obs_data_get_string(card, "soundDevice");
	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "video_device_id", device.c_str());
	obs_data_set_bool(s, "active", true);
	obs_data_set_bool(s, "deactivate_when_not_showing", false);
	obs_data_set_int(s, "res_type", 0);
	// Cards such as the 4K X are USB video devices whose sound is a separate audio device. A custom device with no
	// id is none at all, for when Windows records it instead, so the card isn't opened for its sound twice.
	obs_data_set_bool(s, "use_custom_audio_device", !audio.empty());
	obs_data_set_string(s, "audio_device_id", sound.empty() ? audio.c_str() : "");
	obs_data_set_int(s, "audio_output_mode", 0); // Into the recording, not out of the speakers.
	g_cardHdr = obs_data_get_bool(card, "hdr");
	g_cardBrightest = 0;
	g_cardMovingNs = 0;
	g_cardTenBitFailed = false;
	g_cardTenBit = tuneCaptureCard(s, width, height, fps, g_cardHdr, g_cardHdr);
	g_cardOpenedAt = os_gettime_ns();
	g_captureCard = createSource("dshow_input", "Capture card", s);
	obs_data_release(s);
	if (!g_captureCard) {
		error = "Could not open the capture card. Check it's plugged in, and closed in other apps such as OBS or 4K Capture Utility.";
		return false;
	}
	g_cardSound = nullptr;
	if (!sound.empty()) {
		obs_data_t *ws = obs_data_create();
		obs_data_set_string(ws, "device_id", sound.c_str());
		obs_source_t *wasapi = createSource("wasapi_input_capture", "Capture card sound", ws);
		obs_data_release(ws);
		if (wasapi) {
			// Owned with the other sound sources, and released and taken off its channel with them.
			g_audioSources.push_back(wasapi);
			obs_set_output_source((uint32_t)g_audioSources.size(), wasapi);
			g_cardSound = wasapi;
			blog(LOG_INFO, "Capture card sound recorded through Windows");
		} else {
			blog(LOG_WARNING, "Could not record the capture card's sound through Windows");
		}
	}
	if (!audio.empty() && !g_cardSound)
		g_cardSound = g_captureCard;
	// Its own track, if wanted, is added once the other sources have theirs.
	obs_source_set_audio_mixers(g_captureCard, g_cardSound == g_captureCard ? 1 : 0);
	obs_source_set_muted(g_captureCard, g_cardSound != g_captureCard);
	if (g_cardSound) {
		obs_source_set_audio_mixers(g_cardSound, 1);
		obs_source_set_volume(g_cardSound, obs_data_has_user_value(card, "volume") ? (float)obs_data_get_double(card, "volume") : 1.0f);
	}
	g_captureCardItem = obs_scene_add(g_scene, g_captureCard);
	fitToCanvas(g_captureCardItem, width, height);
	obs_add_main_rendered_callback(probeCard, nullptr);
	return true;
}

/**
 * Opens the capture card again, for one that has sent no picture: it wasn't found when capture started, such as
 * while it was still starting up after being plugged in, or another app had it. The card's sizes are read afresh,
 * and updating an active dshow_input reopens it, which looks for the device again.
 */
bool reopenCard(const char *why, std::string &error)
{
	if (!g_captureCard) {
		error = "No capture card is being recorded";
		return false;
	}
	obs_video_info ovi;
	if (!obs_get_video_info(&ovi)) {
		error = "Capture is not running";
		return false;
	}
	obs_data_t *s = obs_source_get_settings(g_captureCard);
	obs_data_set_int(s, "res_type", 0); // The card's own choice, unless it now lists its sizes.
	obs_data_set_bool(s, "active", true);
	g_cardTenBit = tuneCaptureCard(s, ovi.base_width, ovi.base_height, ovi.fps_num, g_cardHdr, g_cardHdr && !g_cardTenBitFailed);
	g_cardBrightest = 0;
	g_cardMovingNs = 0;
	g_cardProbed = false;
	g_cardOpenedAt = os_gettime_ns();
	obs_source_update(g_captureCard, s);
	obs_data_release(s);
	blog(LOG_INFO, "Capture card opened again, %s", why);
	return true;
}

bool cmdReopenCard(std::string &error)
{
	return reopenCard("as it had sent no picture", error);
}

/**
 * Goes back to 8-bit when the card was asked for 10-bit P010 and has shown only a plain, still picture since, which
 * some cards send for P010 at some sizes. A console that's off looks the same, and costs only the 10-bit until
 * capture restarts.
 */
void checkTenBit()
{
	if (!g_cardTenBit || !g_cardProbed || !g_cardBlank || g_cardMovingNs > 0 ||
	    os_gettime_ns() - g_cardOpenedAt < TEN_BIT_GRACE_NS)
		return;
	g_cardTenBitFailed = true;
	std::string error;
	reopenCard("in 8-bit, as 10-bit sent no picture", error);
}

/**
 * Names the graphics adapter at an index, in the order libobs-d3d11 counts them, and says whether it is Windows'
 * software renderer. That one comes first while a graphics driver is being installed, which leaves capture running
 * on the CPU and the encoder on whatever other GPU is left until capture starts again.
 */
bool adapterIsSoftware(UINT index, std::string &name)
{
	IDXGIFactory1 *factory = nullptr;
	if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), (void **)&factory)))
		return false;
	bool software = false;
	IDXGIAdapter1 *adapter = nullptr;
	if (SUCCEEDED(factory->EnumAdapters1(index, &adapter))) {
		DXGI_ADAPTER_DESC1 desc = {};
		if (SUCCEEDED(adapter->GetDesc1(&desc))) {
			char utf8[256] = {};
			WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, utf8, sizeof(utf8) - 1, nullptr, nullptr);
			name = utf8;
			// The Microsoft Basic Render Driver is vendor 0x1414, device 0x8c, and not always flagged as software.
			software = (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) || (desc.VendorId == 0x1414 && desc.DeviceId == 0x8c);
		}
		adapter->Release();
	}
	factory->Release();
	return software;
}

bool cmdStart(obs_data_t *c, obs_data_t *reply, std::string &error)
{
	const uint32_t width = (uint32_t)obs_data_get_int(c, "width");
	const uint32_t height = (uint32_t)obs_data_get_int(c, "height");
	const int bitrate = (int)obs_data_get_int(c, "bitrateKbps");
	const bool testPattern = obs_data_get_bool(c, "testPattern");
	g_vertical = obs_data_get_bool(c, "vertical");
	g_canvasWidth = width;
	g_canvasHeight = height;

	obs_video_info ovi = {};
	ovi.graphics_module = "libobs-d3d11";
	ovi.fps_num = (uint32_t)obs_data_get_int(c, "fps");
	ovi.fps_den = 1;
	ovi.base_width = ovi.output_width = width;
	ovi.base_height = ovi.output_height = height;
	g_hdr = obs_data_get_bool(c, "hdr");
	ovi.output_format = g_hdr ? VIDEO_FORMAT_P010 : VIDEO_FORMAT_NV12;
	ovi.colorspace = g_hdr ? VIDEO_CS_2100_PQ : VIDEO_CS_709;
	ovi.range = VIDEO_RANGE_PARTIAL;
	ovi.scale_type = OBS_SCALE_BICUBIC;
	ovi.gpu_conversion = true;
	ovi.adapter = 0;
	const int video = obs_reset_video(&ovi);
	if (video != OBS_VIDEO_SUCCESS) {
		error = "Could not start video on this GPU (code " + std::to_string(video) + ")";
		return false;
	}
	std::string gpu;
	const bool softwareGpu = adapterIsSoftware(ovi.adapter, gpu);
	if (softwareGpu)
		blog(LOG_WARNING, "Capture is on %s, the CPU, because no graphics driver was ready", gpu.c_str());
	obs_data_set_string(reply, "gpu", gpu.c_str());
	obs_data_set_bool(reply, "softwareGpu", softwareGpu);
	// On an HDR monitor, Windows shows ordinary content at the SDR brightness its slider sets. Matching it keeps
	// the desktop and SDR games at the brightness you see, in an HDR picture and when HDR is turned into SDR.
	// Otherwise libobs's own defaults. They must always be set: libobs starts both at 0, and an HDR picture, such
	// as a console's through a capture card, is divided by the SDR white level, which leaves it black.
	const double sdrWhite = obs_data_get_double(c, "sdrWhiteNits");
	const float HDR_PEAK_NITS = 1000.0f, DEFAULT_SDR_WHITE_NITS = 300.0f;
	obs_set_video_levels(sdrWhite >= 80.0 && sdrWhite <= 480.0 ? (float)sdrWhite : DEFAULT_SDR_WHITE_NITS, HDR_PEAK_NITS);
	obs_data_set_bool(reply, "hdr", g_hdr);
	obs_audio_info2 oai = {};
	oai.samples_per_sec = 48000;
	oai.speakers = SPEAKERS_STEREO;
	if (!obs_reset_audio2(&oai)) {
		error = "Could not start audio";
		return false;
	}
	if (!loadModules(obs_data_get_string(c, "root"))) {
		error = "Could not load capture modules";
		return false;
	}

	g_scene = obs_scene_create(SCENE_NAME);
	g_noMonitorFallback = obs_data_get_bool(c, "noMonitorFallback");
	obs_set_output_source(0, obs_scene_get_source(g_scene));
	if (testPattern) {
		obs_data_t *s = obs_data_create();
		obs_data_set_int(s, "color", 0xff2a8c3f);
		obs_data_set_int(s, "width", width);
		obs_data_set_int(s, "height", height);
		g_card = createSource("color_source_v3", "Test Pattern", s);
		obs_data_release(s);
		g_cardItem = obs_scene_add(g_scene, g_card);
	} else if (obs_data_t *card = obs_data_get_obj(c, "card")) {
		const bool added = addCaptureCard(card, width, height, ovi.fps_num, error);
		obs_data_release(card);
		if (!added)
			return false;
	} else if (obs_data_t *target = obs_data_get_obj(c, "manualTarget")) {
		const bool added = addManualTarget(target, error);
		obs_data_release(target);
		if (!added)
			return false;
	} else {
		// Order matters: the game layer sits over the display, and is empty until it hooks.
		g_display = createSource("monitor_capture", "Display");
		g_displayItem = obs_scene_add(g_scene, g_display);
		obs_sceneitem_set_visible(g_displayItem, !g_noMonitorFallback);
		fitToCanvas(g_displayItem, width, height);
		if (!aimDisplay(false, 0, 0, error))
			return false;

		obs_data_t *gs = obs_data_create();
		obs_data_set_string(gs, "capture_mode", "window");
		// Copy game frames only at capture's frame rate: a 240 fps game isn't slowed by copying frames nobody uses.
		obs_data_set_bool(gs, "limit_framerate", true);
		obs_data_set_bool(gs, "capture_cursor", true);
		obs_data_set_bool(gs, "anti_cheat_hook", true);
		g_game = createSource("game_capture", "Game", gs);
		obs_data_release(gs);
		g_gameItem = obs_scene_add(g_scene, g_game);
		fitToCanvas(g_gameItem, width, height);
		obs_sceneitem_set_visible(g_gameItem, false);

		g_gameWindow = createSource("window_capture", "Game Window");
		if (g_gameWindow) {
			g_gameWindowItem = obs_scene_add(g_scene, g_gameWindow);
			obs_sceneitem_set_visible(g_gameWindowItem, false);
			fitToCanvas(g_gameWindowItem, width, height);
		}
	}
	obs_data_t *camera = obs_data_get_obj(c, "camera");
	// A device can only be opened once, so a card also chosen as the webcam is only the card.
	if (camera && g_captureCard) {
		obs_data_t *card = obs_data_get_obj(c, "card");
		const bool same = strcmp(obs_data_get_string(card, "device"), obs_data_get_string(camera, "device")) == 0;
		obs_data_release(card);
		if (same) {
			blog(LOG_WARNING, "The webcam is the capture card, so it isn't shown twice");
			obs_data_release(camera);
			camera = nullptr;
		}
	}
	g_isolatedWebcam = obs_data_get_bool(c, "isolatedWebcam");
	const bool cameraOn = camera && obs_data_get_bool(camera, "on");
	g_webcamOn = cameraOn;
	if (camera) {
		addCamera(camera, testPattern);
		obs_data_release(camera);
	}
	layoutGame(cameraOn && !g_isolatedWebcam);
	if (g_noMonitorFallback && !testPattern && g_game) {
		obs_data_t *black = obs_data_create();
		obs_data_set_int(black, "color", 0xff000000);
		obs_data_set_int(black, "width", width);
		obs_data_set_int(black, "height", height);
		g_privacyCard = createSource("color_source_v3", "Privacy screen", black);
		obs_data_release(black);
		if (!g_privacyCard) { error = "Could not create privacy screen"; return false; }
		g_privacyItem = obs_scene_add(g_scene, g_privacyCard);
		obs_sceneitem_set_visible(g_privacyItem, true);
		obs_add_tick_callback(privacyTick, nullptr);
	}


	g_stagingDir = obs_data_get_string(c, "stagingDir");
	g_cpuInfo = os_cpu_usage_info_start();
	int tracks = createAudioSources(c);
	if (g_cardSound && tracks < MAX_AUDIO_TRACKS) {
		obs_data_t *card = obs_data_get_obj(c, "card");
		if (obs_data_get_bool(card, "ownTrack"))
			obs_source_set_audio_mixers(g_cardSound, 1u | (1u << tracks++));
		obs_data_release(card);
	}
	// Recordings name each audio track after its encoder, so editors show "Discord" instead of "Track 3".
	obs_data_array_t *trackNames = obs_data_get_array(c, "trackNames");
	for (int track = 0; track < tracks; track++) {
		obs_data_t *as = obs_data_create();
		obs_data_set_int(as, "bitrate", track == 0 ? MAIN_AUDIO_KBPS : EXTRA_AUDIO_KBPS);
		std::string name = "Track " + std::to_string(track + 1);
		if (trackNames && (size_t)track < obs_data_array_count(trackNames)) {
			obs_data_t *item = obs_data_array_item(trackNames, track);
			const char *given = obs_data_get_string(item, "name");
			if (given && *given)
				name = given;
			obs_data_release(item);
		}
		obs_encoder_t *encoder = obs_audio_encoder_create("ffmpeg_aac", name.c_str(), as, track, nullptr);
		obs_data_release(as);
		if (!encoder) {
			obs_data_array_release(trackNames);
			error = "Could not create the audio encoder";
			return false;
		}
		obs_encoder_set_audio(encoder, obs_get_audio());
		g_audio.push_back(encoder);
	}
	obs_data_array_release(trackNames);
	obs_data_set_int(reply, "audioTracks", tracks);
	setCapturePrivacy(obs_data_get_bool(c, "privacyPaused"));

	g_replay = obs_output_create("afterclip_replay", "Replay Buffer", nullptr, nullptr);
	if (!g_replay) {
		error = "Could not create the replay buffer";
		return false;
	}
	g_replayRange.configure(obs_data_get_int(c, "bufferSeconds"), obs_data_get_int(c, "bufferMaxMb"));
	for (size_t i = 0; i < g_audio.size(); i++)
		obs_output_set_audio_encoder(g_replay, g_audio[i], i);
	signal_handler_t *sh = obs_output_get_signal_handler(g_replay);
	signal_handler_connect(sh, "start", onReplayStart, nullptr);
	signal_handler_connect(sh, "stop", onReplayStop, nullptr);

	const char *encoder = startReplayWithEncoder(obs_data_get_string(c, "encoder"), obs_data_get_string(c, "codec"), bitrate, obs_data_get_string(c, "preset"), obs_data_get_bool(c, "multipass"));
	if (!encoder) {
		error = "No video encoder could start";
		return false;
	}
	obs_data_set_string(reply, "encoder", encoder);
	return true;
}

void clearWebcamView()
{
	if (g_webcamView) {
		obs_view_remove(g_webcamView);
		obs_view_destroy(g_webcamView);
		g_webcamView = nullptr;
	}
	if (g_webcamScene) {
		obs_scene_release(g_webcamScene);
		g_webcamScene = nullptr;
	}
}

bool attachWebcamEncoder()
{
	obs_video_info info{};
	if (!obs_get_video_info(&info))
		return false;
	info.base_width = info.output_width = 640;
	info.base_height = info.output_height = 360;
	info.output_format = VIDEO_FORMAT_NV12;
	info.colorspace = VIDEO_CS_709;
	info.range = VIDEO_RANGE_PARTIAL;
	g_webcamScene = obs_scene_create("Separate webcam");
	g_webcamView = obs_view_create();
	if (!g_webcamScene || !g_webcamView)
		return false;
	fitToCanvas(obs_scene_add(g_webcamScene, g_camera), info.base_width, info.base_height);
	obs_view_set_source(g_webcamView, 0, obs_scene_get_source(g_webcamScene));
	video_t *video = obs_view_add2(g_webcamView, &info);
	if (!video)
		return false;
	obs_data_t *settings = encoderSettings("obs_x264", 2500, "speed", false);
	obs_encoder_t *encoder = obs_video_encoder_create("obs_x264", "Webcam", settings, nullptr);
	obs_data_release(settings);
	if (!encoder)
		return false;
	obs_encoder_set_video(encoder, video);
	const uint32_t divisor = (uint32_t)(((uint64_t)info.fps_num + 30ull * info.fps_den - 1) / (30ull * info.fps_den));
	if (divisor > 1)
		obs_encoder_set_frame_rate_divisor(encoder, divisor);
	obs_output_set_video_encoder2(g_record, encoder, 1);
	obs_encoder_release(encoder);
	return obs_output_get_video_encoder2(g_record, 1) != nullptr;
}

bool attachRecordingEncoders(bool independent)
{
	if (!independent) {
		obs_output_set_video_encoder(g_record, g_video);
		for (size_t i = 0; i < g_audio.size(); i++)
			obs_output_set_audio_encoder(g_record, g_audio[i], i);
		return true;
	}
	// libobs pauses encoders, so the recording needs its own while replay keeps running.
	obs_data_t *settings = obs_encoder_get_settings(g_video);
	obs_encoder_t *video = obs_video_encoder_create(obs_encoder_get_id(g_video), "Recording video", settings, nullptr);
	obs_data_release(settings);
	if (!video)
		return false;
	obs_encoder_set_video(video, obs_get_video());
	obs_output_set_video_encoder(g_record, video);
	obs_encoder_release(video);
	for (size_t i = 0; i < g_audio.size(); i++) {
		settings = obs_encoder_get_settings(g_audio[i]);
		obs_encoder_t *audio = obs_audio_encoder_create(obs_encoder_get_id(g_audio[i]), obs_encoder_get_name(g_audio[i]), settings, i, nullptr);
		obs_data_release(settings);
		if (!audio)
			return false;
		obs_encoder_set_audio(audio, obs_get_audio());
		obs_output_set_audio_encoder(g_record, audio, i);
		obs_encoder_release(audio);
	}
	return true;
}

bool cmdRecordStart(obs_data_t *c, std::string &error)
{
	if (g_capturePrivate) {
		error = "Resume privacy pause before starting a recording";
		return false;
	}
	if (g_record && (obs_output_active(g_record) || WaitForSingleObject(g_recordStopped, 0) != WAIT_OBJECT_0)) {
		error = "The previous recording is still stopping";
		return false;
	}
	g_recordingIncomplete = false;
	obs_output_release(g_record);
	g_record = nullptr;
	clearWebcamView();
	if (g_isolatedWebcam && (!g_camera || !g_webcamOn)) {
		error = "Choose and turn on a webcam for separate webcam recording";
		return false;
	}
	if (!g_record) {
		g_record = obs_output_create("mp4_output", "Recording", nullptr, nullptr);
		if (!g_record) {
			error = "Could not create the recording output";
			return false;
		}
		signal_handler_t *sh = obs_output_get_signal_handler(g_record);
		signal_handler_connect(sh, "start", onRecordStart, nullptr);
		signal_handler_connect(sh, "stop", onRecordStop, nullptr);
		signal_handler_connect(sh, "file_changed", onRecordFileChanged, nullptr);
	}
	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "path", obs_data_get_string(c, "path"));
	// The output names later parts itself from these, when splitting.
	const long long splitSeconds = obs_data_get_int(c, "splitSeconds");
	obs_data_set_bool(s, "split_file", splitSeconds > 0);
	obs_data_set_int(s, "max_time_sec", splitSeconds);
	obs_data_set_string(s, "directory", obs_data_get_string(c, "directory"));
	obs_data_set_string(s, "format", obs_data_get_string(c, "format"));
	obs_data_set_string(s, "extension", "mp4");
	obs_data_set_bool(s, "allow_spaces", true);
	obs_output_update(g_record, s);
	obs_data_release(s);
	g_recordCanPause = obs_data_get_bool(c, "pauseable");
	if (!attachRecordingEncoders(g_recordCanPause) || (g_isolatedWebcam && !attachWebcamEncoder())) {
		error = "Could not set up the recording encoders";
		obs_output_release(g_record);
		g_record = nullptr;
		clearWebcamView();
		return false;
	}
	ResetEvent(g_recordStopped);
	if (!obs_output_start(g_record)) {
		const char *why = obs_output_get_last_error(g_record);
		error = why ? why : "Recording could not start";
		obs_output_release(g_record);
		g_record = nullptr;
		clearWebcamView();
		SetEvent(g_recordStopped);
		return false;
	}
	return true;
}

void shutdownAll()
{
	if (g_regionTick) {
		obs_remove_tick_callback(updateRegion, nullptr);
		obs_source_dec_showing(g_display);
		g_regionTick = false;
	}
	if (g_privacyItem) {
		obs_remove_tick_callback(privacyTick, nullptr);
		obs_sceneitem_remove(g_privacyItem);
		obs_source_release(g_privacyCard);
	}
	setMeters(false);
	// Filters come off before anything is released, or shutdown destroys them twice.
	for (size_t i = 0; i < g_cleanFilters.size(); i++) {
		obs_source_filter_remove(g_cleanFilterOwners[i], g_cleanFilters[i]);
		obs_source_release(g_cleanFilters[i]);
	}
	for (size_t i = 0; i < g_toneGates.size(); i++) {
		obs_source_filter_remove(g_toneGateOwners[i], g_toneGates[i]);
		obs_source_release(g_toneGates[i]);
	}
	g_toneGates.clear();
	g_toneGateOwners.clear();
	if (g_cpuInfo)
		os_cpu_usage_info_destroy(g_cpuInfo);
	if (g_record && obs_output_active(g_record)) {
		obs_output_stop(g_record);
		if (WaitForSingleObject(g_recordStopped, 8000) != WAIT_OBJECT_0)
			g_recordingIncomplete = true;
	}
	if (g_disk && obs_output_active(g_disk))
		obs_output_force_stop(g_disk);
	if (g_replay && obs_output_active(g_replay))
		obs_output_force_stop(g_replay);
	obs_set_output_source(0, nullptr);
	for (size_t i = 0; i < g_audioSources.size(); i++)
		obs_set_output_source((uint32_t)i + 1, nullptr);
	if (g_displayItem)
		obs_sceneitem_remove(g_displayItem);
	if (g_gameItem)
		obs_sceneitem_remove(g_gameItem);
	if (g_gameWindowItem)
		obs_sceneitem_remove(g_gameWindowItem);
	if (g_cardItem)
		obs_sceneitem_remove(g_cardItem);
	if (g_cameraItem)
		obs_sceneitem_remove(g_cameraItem);
	if (g_captureCardItem)
		obs_sceneitem_remove(g_captureCardItem);
	obs_output_release(g_record);
	clearWebcamView();
	obs_output_release(g_disk);
	obs_output_release(g_replay);
	g_replayRange.clear();
	obs_encoder_release(g_video);
	for (obs_encoder_t *encoder : g_audio)
		obs_encoder_release(encoder);
	obs_source_release(g_display);
	obs_source_release(g_game);
	obs_source_release(g_gameWindow);
	for (obs_source_t *source : g_audioSources)
		obs_source_release(source);
	obs_source_release(g_card);
	obs_source_release(g_camera);
	if (g_captureCard) {
		obs_remove_main_rendered_callback(probeCard, nullptr);
		obs_enter_graphics();
		gs_stagesurface_destroy(g_probeStage);
		gs_texrender_destroy(g_probeRender);
		gs_stagesurface_destroy(g_previewStage);
		gs_texrender_destroy(g_previewRender);
		obs_leave_graphics();
		g_probeStage = nullptr;
		g_probeRender = nullptr;
		g_previewStage = nullptr;
		g_previewRender = nullptr;
		g_previewStaged = false;
	}
	obs_source_release(g_captureCard);
	g_cardSound = nullptr;
	obs_scene_release(g_scene);
	// Sources are destroyed on a background queue, and shutting down before it drains destroys them twice.
	obs_wait_for_destroy_queue();
	obs_shutdown();
}

/** One frame on its way out of the video thread. It only copies there, so the disk can't hold up capture. */
struct ScreenshotFrame {
	HANDLE ready = nullptr;
	bool taken = false;
	uint32_t width = 0, height = 0;
	std::vector<uint8_t> nv12;
};

void onScreenshotFrame(void *param, video_data *frame)
{
	ScreenshotFrame *shot = static_cast<ScreenshotFrame *>(param);
	if (shot->taken)
		return;
	// P010 has two bytes for each sample where NV12 has one, in the same layout.
	const size_t row = (size_t)shot->width * (g_hdr ? 2 : 1);
	const uint32_t height = shot->height;
	shot->nv12.resize(row * height * 3 / 2);
	uint8_t *to = shot->nv12.data();
	for (uint32_t y = 0; y < height; y++, to += row)
		memcpy(to, frame->data[0] + (size_t)y * frame->linesize[0], row);
	for (uint32_t y = 0; y < height / 2; y++, to += row)
		memcpy(to, frame->data[1] + (size_t)y * frame->linesize[1], row);
	shot->taken = true;
	SetEvent(shot->ready);
}

/** Saves the next frame as raw NV12. Asking for frames only lasts for this one, so play pays nothing for it. */
bool cmdScreenshot(obs_data_t *c, obs_data_t *reply, std::string &error)
{
	const DWORD WAIT_MS = 3000;
	obs_video_info ovi = {};
	if (!obs_get_video_info(&ovi) || !g_replay) {
		error = "Capture is not running";
		return false;
	}
	ScreenshotFrame shot;
	shot.ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
	shot.width = ovi.output_width;
	shot.height = ovi.output_height;
	obs_add_raw_video_callback(nullptr, onScreenshotFrame, &shot);
	const bool arrived = WaitForSingleObject(shot.ready, WAIT_MS) == WAIT_OBJECT_0;
	obs_remove_raw_video_callback(onScreenshotFrame, &shot);
	CloseHandle(shot.ready);
	if (!arrived) {
		error = "Capture did not send a picture";
		return false;
	}
	// Opened here and not through libobs, because a file can't cross between two C runtimes.
	const char *path = obs_data_get_string(c, "path");
	std::wstring widePath(MultiByteToWideChar(CP_UTF8, 0, path, -1, nullptr, 0), L'\0');
	MultiByteToWideChar(CP_UTF8, 0, path, -1, widePath.data(), (int)widePath.size());
	FILE *file = _wfopen(widePath.c_str(), L"wb");
	const bool written = file && fwrite(shot.nv12.data(), 1, shot.nv12.size(), file) == shot.nv12.size();
	if (file)
		fclose(file);
	if (!written) {
		error = "Could not save the screenshot";
		return false;
	}
	obs_data_set_int(reply, "width", shot.width);
	obs_data_set_int(reply, "height", shot.height);
	obs_data_set_string(reply, "format", g_hdr ? "p010" : "nv12");
	return true;
}

/** Starts writing the buffer to disk as well, in files of `segmentSeconds`, with the buffer's own encoders. */
bool cmdDiskStart(obs_data_t *c, std::string &error)
{
	if (!g_replay || !g_video) {
		error = "Capture is not running";
		return false;
	}
	if (g_disk && obs_output_active(g_disk))
		return true;
	obs_data_t *s = obs_data_create();
	obs_data_set_string(s, "path", obs_data_get_string(c, "path"));
	obs_data_set_bool(s, "split_file", true);
	obs_data_set_int(s, "max_time_sec", obs_data_get_int(c, "segmentSeconds"));
	obs_data_set_int(s, "max_size_mb", 0);
	obs_data_set_string(s, "directory", obs_data_get_string(c, "directory"));
	obs_data_set_string(s, "format", "Buffer %CCYY-%MM-%DD %hh-%mm-%ss");
	obs_data_set_string(s, "extension", "mp4");
	obs_data_set_bool(s, "allow_spaces", true);
	obs_data_set_bool(s, "allow_overwrite", false);
	if (!g_disk) {
		g_disk = obs_output_create("ffmpeg_muxer", "Disk Buffer", s, nullptr);
		if (!g_disk) {
			obs_data_release(s);
			error = "Could not create the disk buffer";
			return false;
		}
		signal_handler_t *sh = obs_output_get_signal_handler(g_disk);
		signal_handler_connect(sh, "start", onDiskStart, nullptr);
		signal_handler_connect(sh, "stop", onDiskStop, nullptr);
		signal_handler_connect(sh, "file_changed", onDiskFileChanged, nullptr);
	} else {
		obs_output_update(g_disk, s);
	}
	obs_data_release(s);
	obs_output_set_video_encoder(g_disk, g_video);
	for (size_t i = 0; i < g_audio.size(); i++)
		obs_output_set_audio_encoder(g_disk, g_audio[i], i);
	if (!obs_output_start(g_disk)) {
		const char *why = obs_output_get_last_error(g_disk);
		error = why ? why : "The disk buffer could not start";
		return false;
	}
	return true;
}

/**
 * Restarts the RAM buffer at a new length, which libobs only reads when it starts. What it held is lost, so the
 * app saves it first, or has it on disk already. The stop and start aren't reported, since nothing failed.
 */
bool cmdReplayWindow(obs_data_t *c, std::string &error)
{
	if (!g_replay || !obs_output_active(g_replay)) {
		error = "Replay buffer is not running";
		return false;
	}
	g_quietReplayStop = true;
	g_quietReplayStart = true;
	ResetEvent(g_replayStopped);
	obs_output_stop(g_replay);
	if (WaitForSingleObject(g_replayStopped, 5000) != WAIT_OBJECT_0) {
		g_quietReplayStop = false;
		g_quietReplayStart = false;
		error = "The buffer did not stop in time";
		return false;
	}
	g_replayRange.configure(obs_data_get_int(c, "bufferSeconds"), obs_data_get_int(c, "bufferMaxMb"));
	if (!obs_output_start(g_replay)) {
		g_quietReplayStart = false;
		// Reported as a stop, so the app restarts capture the way it does after any failure.
		emitOutputEvent("replay", false, nullptr, nullptr, -1);
		error = "The buffer could not start again";
		return false;
	}
	blog(LOG_INFO, "RAM buffer now %lld seconds", obs_data_get_int(c, "bufferSeconds"));
	return true;
}

/**
 * Stops or starts just the RAM buffer, leaving the sources running, so a capture card with nothing on it costs no
 * encoding while it's still watched for a picture. The stop isn't reported as a failure; the start is reported
 * as usual. The app stops the buffer on disk first.
 */
bool cmdBufferPaused(obs_data_t *c, std::string &error)
{
	if (!g_replay) {
		error = "Capture is not running";
		return false;
	}
	const bool pause = obs_data_get_bool(c, "paused");
	if (pause != obs_output_active(g_replay))
		return true;
	if (!pause) {
		if (!obs_output_start(g_replay)) {
			const char *why = obs_output_get_last_error(g_replay);
			error = why ? why : "The buffer could not start again";
			return false;
		}
		blog(LOG_INFO, "Buffer started again");
		return true;
	}
	if (g_record && obs_output_active(g_record) && !obs_data_get_bool(c, "recordingOnly")) {
		error = "Recording";
		return false;
	}
	g_quietReplayStop = true;
	ResetEvent(g_replayStopped);
	obs_output_stop(g_replay);
	if (WaitForSingleObject(g_replayStopped, 5000) != WAIT_OBJECT_0) {
		g_quietReplayStop = false;
		error = "The buffer did not stop in time";
		return false;
	}
	blog(LOG_INFO, "Buffer paused while the capture card shows no picture");
	return true;
}

/** Runs one command. Returns false when the engine should exit. */
bool handle(const std::string &line)
{
	obs_data_t *c = obs_data_create_from_json(line.c_str());
	if (!c)
		return true;
	const std::string cmd = obs_data_get_string(c, "cmd");
	obs_data_t *reply = obs_data_create();
	obs_data_set_int(reply, "id", obs_data_get_int(c, "id"));
	std::string error;
	bool ok = true;
	bool keepRunning = true;

	if (cmd == "start") {
		ok = cmdStart(c, reply, error);
	} else if (cmd == "shutdown") {
		keepRunning = false;
	} else if (cmd == "audioChoices") {
		listChoices(reply, "outputs", "wasapi_output_capture", "device_id");
		listChoices(reply, "inputs", "wasapi_input_capture", "device_id");
		listChoices(reply, "apps", "wasapi_process_output_capture", "window");
	} else if (cmd == "testStopReplay") {
		// Only on the tests' colour card, so nothing real can be stopped this way.
		ok = g_card && g_replay;
		if (ok)
			obs_output_force_stop(g_replay);
		else
			error = "Only for tests";
	} else if (cmd == "captureTargets") {
		listChoices(reply, "monitors", "monitor_capture", "monitor_id");
		listChoices(reply, "windows", "window_capture", "window");
	} else if (cmd == "cameraChoices") {

		listChoices(reply, "cameras", "dshow_input", "video_device_id");
	} else if (cmd == "cardStatus") {
		checkTenBit();
		// A card that another app holds, or that was unplugged, never sends a frame, so its size stays 0.
		obs_data_set_bool(reply, "card", g_captureCard != nullptr);
		obs_data_set_int(reply, "width", g_captureCard ? obs_source_get_width(g_captureCard) : 0);
		obs_data_set_int(reply, "height", g_captureCard ? obs_source_get_height(g_captureCard) : 0);
		// Plain and still, such as the card's own NO SIGNAL screen. Absent until the first copy is judged.
		if (g_cardProbed)
			obs_data_set_bool(reply, "blank", g_cardBlank);
		// How long the picture has moved, and the brightest it got meanwhile, out of 255, for the HDR check.
		obs_video_info ovi = {};
		if (obs_get_video_info(&ovi) && ovi.fps_num) {
			obs_data_set_double(reply, "movingSeconds", g_cardMovingNs.load() / 1e9);
			obs_data_set_int(reply, "brightest", g_cardBrightest);
		}
	} else if (cmd == "cardPreview") {
		cardPreview(reply);
	} else if (cmd == "bufferPaused") {
		ok = cmdBufferPaused(c, error);
	} else if (cmd == "reopenCard") {
		ok = cmdReopenCard(error);
	} else if (cmd == "listDevices") {
		// Only what listing needs, so devices can be chosen while capture is stopped.
		ok = loadListingModules(obs_data_get_string(c, "root"));
		if (!ok)
			error = "Could not load the device modules";
	} else if (cmd == "cardChoices") {
		listChoices(reply, "cards", "dshow_input", "video_device_id");
		listChoices(reply, "audio", "dshow_input", "audio_device_id");
	} else if (cmd == "cardModes") {
		// Seconds per card, so the app asks a listing engine of its own, never the one capturing.
		obs_data_array_t *modes = cardModes(obs_data_get_string(c, "device"));
		obs_data_set_array(reply, "modes", modes);
		obs_data_array_release(modes);
	} else if (cmd == "camera") {
		ok = showCamera(obs_data_get_bool(c, "on"));
		if (!ok)
			error = "Choose a webcam in Settings, under Video.";


	} else if (cmd == "saveRange") {
		// While privacy paused, the frozen pre-pause replay can be saved even if the buffer has since stopped.
		ok = g_replay && (obs_output_active(g_replay) || g_capturePrivate) && g_replayRange.exportTo(
			obs_data_get_string(c, "path"), obs_data_get_int(c, "seconds"), g_video, g_audio, g_hdr, error);
		if (ok)
			++g_directReplaySaves;
		if (!ok && error.empty())
			error = "Replay buffer is not running";
	} else if (cmd == "screenshot") {
		ok = cmdScreenshot(c, reply, error);
	} else if (cmd == "diskStart") {
		ok = cmdDiskStart(c, error);
	} else if (cmd == "diskSplit") {
		// Finishes the file being written at the next keyframe, so everything up to now can be read.
		calldata_t cd;
		calldata_init(&cd);
		ok = g_disk && obs_output_active(g_disk) && proc_handler_call(obs_output_get_proc_handler(g_disk), "split_file", &cd) &&
		     calldata_bool(&cd, "split_file_enabled");
		calldata_free(&cd);
		if (!ok)
			error = "The disk buffer is not running";
	} else if (cmd == "diskStop") {
		if (g_disk && obs_output_active(g_disk))
			obs_output_stop(g_disk);
	} else if (cmd == "replayWindow") {
		ok = cmdReplayWindow(c, error);
	} else if (cmd == "capturePrivacy") {
		ok = g_scene != nullptr;
		if (ok)
			setCapturePrivacy(obs_data_get_bool(c, "paused"));
		else
			error = "Capture is not running";
	} else if (cmd == "recordStart") {
		ok = cmdRecordStart(c, error);
	} else if (cmd == "recordStop") {
		if (g_record)
			obs_output_stop(g_record);
	} else if (cmd == "recordPause") {
		ok = g_recordCanPause && g_record && obs_output_pause(g_record, obs_data_get_bool(c, "paused"));
		if (!ok)
			error = "The recording could not change pause state";
	} else if (cmd == "display") {
		const bool hasOrigin = obs_data_get_bool(c, "hasOrigin");
		ok = !g_display || aimDisplay(hasOrigin, (int)obs_data_get_int(c, "x"), (int)obs_data_get_int(c, "y"), error);
	} else if (cmd == "displayVisible") {
		if (g_displayItem)
			obs_sceneitem_set_visible(g_displayItem, !g_noMonitorFallback && obs_data_get_bool(c, "visible"));
	} else if (cmd == "gamePrivacy") {
		g_privatePid.store(obs_data_get_bool(c, "privacy") ? (DWORD)obs_data_get_int(c, "pid") : 0);
	} else if (cmd == "game") {
		g_privatePid.store(obs_data_get_bool(c, "privacy") ? (DWORD)obs_data_get_int(c, "pid") : 0);
		aimGamePicture(obs_data_get_string(c, "window"), obs_data_get_bool(c, "preferWindowCapture"));
	} else if (cmd == "cleanMic") {
		const bool on = obs_data_get_bool(c, "on");
		for (obs_source_t *filter : g_cleanFilters)
			obs_source_set_enabled(filter, on);
		blog(LOG_INFO, "Clean Mic %s on %d filter(s)", on ? "on" : "off", (int)g_cleanFilters.size());
		obs_data_set_int(reply, "filters", (long long)g_cleanFilters.size());
	} else if (cmd == "volume") {
		const int index = (int)obs_data_get_int(c, "index");
		const float volume = (float)obs_data_get_double(c, "volume");
		if (index == GAME_AUDIO_INDEX)
			g_gameAudioVolume = volume;
		obs_source_t *source = index == GAME_AUDIO_INDEX ? g_gameAudio
				       : index == CARD_AUDIO_INDEX ? g_cardSound
				       : index >= 0 && index < (int)g_sourceByIndex.size() ? g_sourceByIndex[index]
											   : nullptr;
		if (source)
			obs_source_set_volume(source, volume);
	} else if (cmd == "meters") {
		setMeters(obs_data_get_bool(c, "on"));
	} else if (cmd == "levels") {
		const uint64_t now = os_gettime_ns();
		obs_data_array_t *levels = obs_data_array_create();
		for (auto &meter : g_meters) {
			obs_data_t *item = obs_data_create();
			obs_data_set_int(item, "index", meter->index);
			// No update for a moment means no audio is arriving. Peak can also be -inf, which JSON can't carry.
			const bool fresh = now - meter->updatedNs.load() < 400000000ULL;
			const float peak = meter->peak.load();
			obs_data_set_double(item, "db", fresh && peak > -100.0f ? peak : -100.0);
			obs_data_array_push_back(levels, item);
			obs_data_release(item);
		}
		if (g_metersOn && g_gameAudioChannel && !g_gameAudio) {
			obs_data_t *item = obs_data_create();
			obs_data_set_int(item, "index", GAME_AUDIO_INDEX);
			obs_data_set_double(item, "db", -100.0);
			obs_data_array_push_back(levels, item);
			obs_data_release(item);
		}
		obs_data_set_array(reply, "levels", levels);
		obs_data_array_release(levels);
	} else if (cmd == "stats") {
		addStats(reply);
	} else if (cmd == "marker") {
		ok = g_record && obs_output_active(g_record);
		if (ok) {
			calldata_t cd;
			calldata_init(&cd);
			calldata_set_string(&cd, "chapter_name", obs_data_get_string(c, "name"));
			ok = proc_handler_call(obs_output_get_proc_handler(g_record), "add_chapter", &cd);
			calldata_free(&cd);
		}
		if (!ok)
			error = "Start a recording to add a marker";
	} else if (cmd == "micMute") {
		const bool muted = obs_data_get_bool(c, "muted");
		for (obs_source_t *source : g_micSources)
			obs_source_set_muted(source, muted);
		blog(LOG_INFO, "Mic mute %s on %d source(s)", muted ? "on" : "off", (int)g_micSources.size());
		obs_data_set_int(reply, "sources", (long long)g_micSources.size());
	} else if (cmd == "gameAudio") {
		ok = setGameAudio(obs_data_get_string(c, "window"), obs_data_get_bool(c, "mix"));
		if (!ok)
			error = "Could not create game audio capture";
	} else if (cmd == "gameOff") {
		g_privatePid.store(0);
		if (g_gameItem)
			obs_sceneitem_set_visible(g_gameItem, false);
		if (g_gameWindowItem)
			obs_sceneitem_set_visible(g_gameWindowItem, false);
		const char *why = obs_data_get_string(c, "reason");
		if (why && *why)
			blog(LOG_INFO, "Game capture off: %s", why);
	} else if (cmd == "hooked") {
		obs_data_set_bool(reply, "hooked", gamePictureReady());
	} else {
		ok = false;
		error = "Unknown command " + cmd;
	}

	obs_data_set_bool(reply, "ok", ok);
	if (!ok)
		obs_data_set_string(reply, "error", error.c_str());
	writeLine(reply);
	obs_data_release(reply);
	obs_data_release(c);
	return keepRunning;
}

std::mutex g_queueLock;
std::deque<std::string> g_queue;
HANDLE g_queued = nullptr;

void readCommands()
{
	std::string line;
	while (std::getline(std::cin, line)) {
		if (line.find(R"("cmd":"hideTone")") != std::string::npos) {
			hideOwnTone(line);
			continue;
		}
		std::lock_guard<std::mutex> lock(g_queueLock);
		g_queue.push_back(line);
		SetEvent(g_queued);
	}
	std::lock_guard<std::mutex> lock(g_queueLock);
	g_queue.push_back("{\"cmd\":\"shutdown\"}");
	SetEvent(g_queued);
}

} // namespace

static std::string toUtf8(const wchar_t *s)
{
	const int size = WideCharToMultiByte(CP_UTF8, 0, s, -1, nullptr, 0, nullptr, nullptr);
	std::string out(size > 0 ? size - 1 : 0, '\0');
	if (size > 1)
		WideCharToMultiByte(CP_UTF8, 0, s, -1, out.data(), size, nullptr, nullptr);
	return out;
}

int main()
{
	// Windows refuses desktop duplication to processes that aren't DPI aware, which records black.
	SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

	// Read the wide command line, because a Windows username can contain any character.
	int argc = 0;
	wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
	if (!argv || argc < 3) {
		fprintf(stderr, "usage: afterclip-engine <install-root> <config-dir>\n");
		return 2;
	}
	const std::string root = toUtf8(argv[1]);
	const std::string config = toUtf8(argv[2]);

	// Shared for reading, so the log can be inspected while the engine runs.
	g_log = _wfsopen((std::wstring(argv[2]) + L"\\engine.log").c_str(), L"w", _SH_DENYWR);
	base_set_log_handler(logHandler, nullptr);

	CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
	g_recordStopped = CreateEventW(nullptr, TRUE, TRUE, nullptr);
	g_replayStopped = CreateEventW(nullptr, TRUE, FALSE, nullptr);
	g_queued = CreateEventW(nullptr, FALSE, FALSE, nullptr);

	if (!obs_startup("en-US", config.c_str(), nullptr)) {
		fprintf(stderr, "obs_startup failed\n");
		return 1;
	}
	obs_add_data_path((root + "/data/").c_str());
	registerReplayOutput();
	registerToneGate();

	std::thread(readCommands).detach();

	// The main thread stays free to pump messages, because capture APIs can post to it.
	bool running = true;
	while (running) {
		MsgWaitForMultipleObjects(1, &g_queued, FALSE, INFINITE, QS_ALLINPUT);
		MSG msg;
		while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
			TranslateMessage(&msg);
			DispatchMessageW(&msg);
		}
		for (;;) {
			std::string next;
			{
				std::lock_guard<std::mutex> lock(g_queueLock);
				if (g_queue.empty())
					break;
				next = g_queue.front();
				g_queue.pop_front();
			}
			if (!handle(next)) {
				running = false;
				break;
			}
		}
	}
	shutdownAll();
	if (g_log)
		fclose(g_log);
	// Plugin threads can outlive main's statics, so leave without running them.
	ExitProcess(g_recordingIncomplete ? 3 : 0);
}
