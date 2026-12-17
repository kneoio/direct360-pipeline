import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeFootage, describeTracks } from '../src/gopro.js';

const video = (index, width, height, extra = {}) => ({ index, codec_type: 'video', codec_name: 'h264', width, height, nb_frames: '300', ...extra });
const audio = (index) => ({ index, codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' });

test('a GoPro .360 is two lens tracks', () => {
  const got = describeFootage({ streams: [video(0, 4096, 1344), video(1, 4096, 1344), audio(2)] });
  assert.equal(got.kind, 'gopro');
});

test('one 2:1 track is a 360 video, any other size is flat', () => {
  assert.deepEqual(describeFootage({ streams: [video(0, 3840, 1920), audio(1)] }), { kind: 'equirect', track: 0 });
  assert.deepEqual(describeFootage({ streams: [video(0, 480, 640), audio(1)] }), { kind: 'flat', width: 480, height: 640, track: 0 });
});

test('a cover picture is not the video, wherever it is', () => {
  const cover = (index) => video(index, 480, 640, { codec_name: 'mjpeg', nb_frames: '1', disposition: { attached_pic: 1 } });
  assert.deepEqual(describeFootage({ streams: [video(0, 480, 640), audio(1), cover(2)] }), { kind: 'flat', width: 480, height: 640, track: 0 });
  assert.deepEqual(describeFootage({ streams: [cover(0), video(1, 1920, 1080), audio(2)] }), { kind: 'flat', width: 1920, height: 1080, track: 1 });
  assert.deepEqual(describeFootage({ streams: [cover(0)] }), { error: 'uploaded file has only a cover picture, no video' });
});

test('two video tracks that are not GoPro lenses: the first is the video', () => {
  assert.deepEqual(describeFootage({ streams: [video(0, 480, 640), video(1, 480, 640), audio(2)] }), { kind: 'flat', width: 480, height: 640, track: 0 });
});

test('describeTracks puts every track on one line', () => {
  const line = describeTracks({ streams: [video(0, 480, 640, { disposition: { default: 1 }, tags: { handler_name: 'VideoHandler' } }), audio(1)] });
  assert.match(line, /#0 video\/h264 480x640 frames=300 .*\[default\] handler="VideoHandler"; #1 audio\/aac 2ch 48000Hz/);
  assert.equal(describeTracks(null), 'no tracks');
});
