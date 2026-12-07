// Makes the small video, thumbnail, filmstrip and screenshot the test backend hands out, with the bundled ffmpeg.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ffmpeg = require('ffmpeg-static');
const { ASSETS } = require('./fixtures');

module.exports = async () => {
  // The pages load these from the renderer folder. The build copies them there, so a fresh checkout needs them too.
  const renderer = path.resolve(__dirname, '..', '..', 'renderer');
  if (!fs.existsSync(path.join(renderer, 'qrcode.js'))) fs.copyFileSync(require.resolve('qrcode-generator'), path.join(renderer, 'qrcode.js'));
  if (!fs.existsSync(path.join(renderer, 'ocr-runtime', 'worker.min.js'))) require('../../../scripts/prepare-ocr.js');
  fs.mkdirSync(ASSETS, { recursive: true });
  const make = (name, args) => {
    const file = path.join(ASSETS, name);
    if (!fs.existsSync(file)) execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args, file], { windowsHide: true });
  };
  // Two audio tracks, as a clip with a separate mic track has.
  make('clip.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=6', '-f', 'lavfi', '-i', 'sine=440:d=6', '-f', 'lavfi', '-i', 'sine=880:d=6',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-movflags', '+faststart']);
  make('thumb.jpg', ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:d=1', '-frames:v', '1']);
  make('strip.jpg', ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=8:d=1', '-vf', 'tile=8x1', '-frames:v', '1']);
  make('shot.png', ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=1', '-frames:v', '1']);
};
