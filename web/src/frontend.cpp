// overscanned web frontend: drives the snes9x libretro core from JavaScript.
// MIT licensed (see LICENSE).

#include <cstdint>
#include <cstring>
#include <cmath>
#include <cstdio>
#include <cstdarg>
#include <emscripten/emscripten.h>
#include "libretro.h"

bool overscanned_core_video_wanted();  // snes9x_capture.cpp: false while the layer capture or a frame skip is on

extern "C" {

// ---------------------------------------------------------------- video
static const uint32_t* g_frame = nullptr;
static uint32_t g_frame_copy[512 * 480];
static unsigned g_width = 256, g_height = 224, g_pitch = 256 * 4;
static uint32_t g_frame_count = 0;
static bool g_rgb565 = false;  // snes9x hands over RGB565

static void on_video(const void* data, unsigned width, unsigned height, size_t pitch) {
  if(!data) return;  // duplicated frame
  g_width = width;
  g_height = height;
  if(width > 512) width = 512;
  unsigned row = width * 4;
  if(g_rgb565) {
    for(unsigned y = 0; y < height && y < 480; y++) {
      const uint16_t* in = (const uint16_t*)((const uint8_t*)data + y * pitch);
      uint32_t* out = g_frame_copy + y * width;
      for(unsigned x = 0; x < width; x++) {
        uint16_t c = in[x];
        uint32_t r = c >> 11 & 31, g = c >> 5 & 63, b = c & 31;
        out[x] = (r << 3 | r >> 2) << 16 | (g << 2 | g >> 4) << 8 | (b << 3 | b >> 2);
      }
    }
  } else {
    for(unsigned y = 0; y < height && y < 480; y++) {
      memcpy((uint8_t*)g_frame_copy + y * row, (const uint8_t*)data + y * pitch, row);
    }
  }
  g_pitch = row;
  g_frame = g_frame_copy;
  g_frame_count++;
}

// ---------------------------------------------------------------- audio
// Interleaved stereo int16, drained by JS each frame.
static const unsigned AUDIO_CAP = 48000;  // ~0.5s of stereo samples
static int16_t g_audio[AUDIO_CAP * 2];
static unsigned g_audio_frames = 0;

// The page plays 48 kHz. A core running at another rate (snes9x: the DSP's 32040 Hz) is resampled on
// the way in with a windowed-sinc filter (16 taps, Blackman window, cut a little under the input's
// Nyquist frequency). Straight-line interpolation, used before, leaves images of the sound above
// 16 kHz that make it sound harsh and "digital".
static double g_audio_step = 1.0;  // input rate / 48000
static double g_audio_phase = 0;
static const int TAPS = 16, PHASES = 512;
static float g_kernel[PHASES + 1][TAPS];
static float g_hist[2][TAPS];        // the last TAPS input samples, oldest first
static bool g_kernel_ready = false;

static void make_kernel() {
  const double cutoff = 0.9;          // of the input's Nyquist frequency
  for(int ph = 0; ph <= PHASES; ph++) {
    double frac = (double)ph / PHASES;
    double sum = 0;
    for(int i = 0; i < TAPS; i++) {
      double x = i - (TAPS / 2 - 1) - frac;             // distance from the output point, in input samples
      double s = x == 0 ? 1.0 : sin(M_PI * cutoff * x) / (M_PI * cutoff * x);
      double w = 0.42 + 0.5 * cos(M_PI * x / (TAPS / 2)) + 0.08 * cos(2 * M_PI * x / (TAPS / 2));
      if(fabs(x) >= TAPS / 2) w = 0;
      g_kernel[ph][i] = (float)(s * w);
      sum += s * w;
    }
    for(int i = 0; i < TAPS; i++) g_kernel[ph][i] /= (float)sum;   // unity gain at every phase
  }
  g_kernel_ready = true;
}

static size_t push_audio(const int16_t* data, size_t frames);

static size_t on_audio_batch(const int16_t* data, size_t frames) {
  if(g_audio_step == 1.0) return push_audio(data, frames);
  if(!g_kernel_ready) make_kernel();
  for(size_t i = 0; i < frames; i++) {
    for(int c = 0; c < 2; c++) {
      memmove(g_hist[c], g_hist[c] + 1, (TAPS - 1) * sizeof(float));
      g_hist[c][TAPS - 1] = data[i * 2 + c];
    }
    // output points between the window's middle two samples
    while(g_audio_phase < 1.0) {
      int ph = (int)(g_audio_phase * PHASES + 0.5);
      const float* k = g_kernel[ph];
      int16_t s[2];
      for(int c = 0; c < 2; c++) {
        float acc = 0;
        for(int t = 0; t < TAPS; t++) acc += g_hist[c][t] * k[t];
        s[c] = (int16_t)(acc > 32767 ? 32767 : acc < -32768 ? -32768 : acc);
      }
      push_audio(s, 1);
      g_audio_phase += g_audio_step;
    }
    g_audio_phase -= 1.0;
  }
  return frames;
}

static size_t push_audio(const int16_t* data, size_t frames) {
  size_t room = AUDIO_CAP - g_audio_frames;
  size_t n = frames < room ? frames : room;
  memcpy(g_audio + g_audio_frames * 2, data, n * 4);
  g_audio_frames += n;
  return frames;
}

static void on_audio_sample(int16_t l, int16_t r) {
  int16_t s[2] = {l, r};
  on_audio_batch(s, 1);
}

// ---------------------------------------------------------------- input
static uint16_t g_pad[2] = {0, 0};  // bit = RETRO_DEVICE_ID_JOYPAD_*

static void on_input_poll() {}

static int16_t on_input_state(unsigned port, unsigned device, unsigned index, unsigned id) {
  if(port > 1) return 0;
  if(device != RETRO_DEVICE_JOYPAD) return 0;
  if(id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)g_pad[port];
  return (g_pad[port] >> id) & 1;
}

// ---------------------------------------------------------------- environment
static void on_log(enum retro_log_level level, const char* fmt, ...) {
  va_list args;
  va_start(args, fmt);
  vfprintf(stderr, fmt, args);
  va_end(args);
}

// Core options: none are set (snes9x's defaults), so every lookup answers "not set".
static const char* option_value(const char*) { return nullptr; }

static bool on_environment(unsigned cmd, void* data) {
  switch(cmd) {
  case RETRO_ENVIRONMENT_GET_VARIABLE: {
    auto* var = (retro_variable*)data;
    var->value = option_value(var->key);
    return var->value != nullptr;
  }
  case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
    ((retro_log_callback*)data)->log = on_log;
    return true;
  case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
    auto format = *(retro_pixel_format*)data;
    if(format == RETRO_PIXEL_FORMAT_XRGB8888) { g_rgb565 = false; return true; }
    if(format == RETRO_PIXEL_FORMAT_RGB565) { g_rgb565 = true; return true; }
    return false;
  }
  case RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE:
    // bit 0 video, bit 1 audio. With the layer capture on, the diorama renderer reads the capture
    // planes and never looks at snes9x's own picture, so snes9x skips drawing it.
    *(int*)data = overscanned_core_video_wanted() ? 3 : 2;
    return true;
  case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
  case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
    *(const char**)data = "/system";
    return true;
  case RETRO_ENVIRONMENT_GET_FASTFORWARDING:
    *(bool*)data = false;
    return true;
  case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
    *(bool*)data = false;
    return true;
  case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
    return true;
  default:
    return false;
  }
}

// ---------------------------------------------------------------- exports
EMSCRIPTEN_KEEPALIVE void hd_init() {
  retro_set_environment(on_environment);
  retro_set_video_refresh(on_video);
  retro_set_audio_sample(on_audio_sample);
  retro_set_audio_sample_batch(on_audio_batch);
  retro_set_input_poll(on_input_poll);
  retro_set_input_state(on_input_state);
  retro_init();
}

static bool g_loaded = false;

// The ROM must already be written to the in-memory filesystem at `path`.
EMSCRIPTEN_KEEPALIVE int hd_load(const char* path) {
  if(g_loaded) {
    retro_unload_game();
    g_loaded = false;
  }
  retro_game_info info = {};
  info.path = path;
  g_loaded = retro_load_game(&info);
  if(g_loaded) {
    retro_system_av_info av;
    retro_get_system_av_info(&av);
    double rate = av.timing.sample_rate > 0 ? av.timing.sample_rate : 48000;
    g_audio_step = rate == 48000 ? 1.0 : rate / 48000.0;
    g_audio_phase = 0;
  }
  return g_loaded ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE void hd_run_frame() {
  if(g_loaded) retro_run();
}

EMSCRIPTEN_KEEPALIVE void hd_reset() {
  if(g_loaded) retro_reset();
}

EMSCRIPTEN_KEEPALIVE void hd_set_pad(unsigned port, unsigned mask) {
  if(port < 2) g_pad[port] = (uint16_t)mask;
}

EMSCRIPTEN_KEEPALIVE const uint32_t* hd_frame() { return g_frame; }
EMSCRIPTEN_KEEPALIVE unsigned hd_frame_width() { return g_width; }
EMSCRIPTEN_KEEPALIVE unsigned hd_frame_height() { return g_height; }
EMSCRIPTEN_KEEPALIVE uint32_t hd_frame_count() { return g_frame_count; }

EMSCRIPTEN_KEEPALIVE const int16_t* hd_audio() { return g_audio; }
EMSCRIPTEN_KEEPALIVE unsigned hd_audio_frames() { return g_audio_frames; }
EMSCRIPTEN_KEEPALIVE void hd_audio_clear() { g_audio_frames = 0; }

EMSCRIPTEN_KEEPALIVE double hd_fps() {
  retro_system_av_info av;
  retro_get_system_av_info(&av);
  return av.timing.fps;
}

// Save RAM (battery saves)
EMSCRIPTEN_KEEPALIVE void* hd_sram() { return retro_get_memory_data(RETRO_MEMORY_SAVE_RAM); }
EMSCRIPTEN_KEEPALIVE unsigned hd_sram_size() { return (unsigned)retro_get_memory_size(RETRO_MEMORY_SAVE_RAM); }

// Save states
// The saved state's length is read back with hd_state_length() (kept from an older core whose
// exports couldn't return values while saving).
static uint8_t* g_state = nullptr;
static size_t g_state_size = 0;
static unsigned g_state_length = 0;
EMSCRIPTEN_KEEPALIVE void hd_state_save() {
  g_state_length = 0;
  size_t n = retro_serialize_size();
  if(!n) return;
  if(n > g_state_size) {
    delete[] g_state;
    g_state = new uint8_t[n];
    g_state_size = n;
  }
  if(retro_serialize(g_state, n)) g_state_length = (unsigned)n;
}
EMSCRIPTEN_KEEPALIVE unsigned hd_state_length() { return g_state_length; }
EMSCRIPTEN_KEEPALIVE uint8_t* hd_state_buffer(unsigned size) {
  if(size > g_state_size) {
    delete[] g_state;
    g_state = new uint8_t[size];
    g_state_size = size;
  }
  return g_state;
}
EMSCRIPTEN_KEEPALIVE int hd_state_load(unsigned size) {
  return retro_unserialize(g_state, size) ? 1 : 0;
}

// ---------------------------------------------------------------- layer capture
// Implemented in capture_render.hpp (with snes9x_capture.cpp).
EMSCRIPTEN_KEEPALIVE void* hd_capture_planes();
EMSCRIPTEN_KEEPALIVE void* hd_capture_lines();
EMSCRIPTEN_KEEPALIVE void* hd_vram();
EMSCRIPTEN_KEEPALIVE void* hd_cgram();
EMSCRIPTEN_KEEPALIVE void* hd_capture_sprites();
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_frame();
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_height();
EMSCRIPTEN_KEEPALIVE void hd_capture_enable(int on);

}  // extern "C"
