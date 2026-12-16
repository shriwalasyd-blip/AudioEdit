# Third-party audio codecs

AudioEdit ships unmodified, pinned ffmpeg.wasm browser assets so audio can stay on the user's device. There are no runtime CDN requests. Standard WAV and MP3 use a separate streaming path. Other formats use the browser and FFmpeg fallback.

| Component | Version | License | Local location |
| --- | --- | --- | --- |
| `@ffmpeg/ffmpeg` browser wrapper | 0.12.15 | MIT | `vendor/ffmpeg/` |
| `@ffmpeg/core` single-thread WebAssembly core | 0.12.10 | GPL-2.0-or-later, with included library licenses | `vendor/ffmpeg-core/` |

The wrapper's complete copyright and license text is in [vendor/licenses/ffmpeg-wrapper-MIT.txt](vendor/licenses/ffmpeg-wrapper-MIT.txt). GPL version 2 and version 3 texts are in [vendor/licenses/ffmpeg-core-GPL-2.0.txt](vendor/licenses/ffmpeg-core-GPL-2.0.txt) and [vendor/licenses/ffmpeg-core-GPL-3.0.txt](vendor/licenses/ffmpeg-core-GPL-3.0.txt). The npm packages' original metadata is retained beside the assets. File sizes and SHA-256 hashes are recorded in `vendor/manifest.json`.

## Upstream source and build information

- [ffmpeg.wasm source release v12.15](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/71aa99d37c02a7b4c435275ca9ef50e612f6efa1), containing wrapper 0.12.15 and core 0.12.10.
- [Core build recipe and linked library source references](https://github.com/ffmpegwasm/ffmpeg.wasm/blob/71aa99d37c02a7b4c435275ca9ef50e612f6efa1/Dockerfile).
- [FFmpeg n5.1.4 source](https://github.com/FFmpeg/FFmpeg/tree/n5.1.4), used by the core build recipe.
- [Official core build instructions](https://ffmpegwasm.netlify.app/docs/contribution/core/).
- [Upstream licensing explanation](https://ffmpegwasm.netlify.app/docs/faq/#what-is-the-license-of-ffmpegwasm).

The core's upstream recipe also includes x264, x265, libvpx, LAME, Ogg, Theora, Opus, Vorbis, zlib, libwebp, FreeType, FriBidi, HarfBuzz, libass, and zimg. Their source locations and versions are listed in the linked build recipe; their respective licenses continue to apply. This editor does not modify the bundled binaries.

The core binary is distributed as four parts in `vendor/ffmpeg-core/`. Concatenating `part-aa.bin`, `part-ab.bin`, `part-ac.bin` and `part-ad.bin` in order reproduces the original `ffmpeg-core.wasm` byte for byte. The manifest includes checksums for the parts and the complete binary.

## Streaming MP3

The app ships the following local browser bundles. No public CDN is contacted when the editor runs.

- [mpg123-decoder 1.0.3](https://registry.npmjs.org/mpg123-decoder/-/mpg123-decoder-1.0.3.tgz) supplies `dist/mpg123-decoder.min.js` as `vendor/stream/decoder.js`. See [decoder sources and build](https://github.com/eshaz/wasm-audio-decoders/tree/main/src/mpg123-decoder), [MIT notice](vendor/stream/decoder-LICENSE.txt), [mpg123 sources](https://www.mpg123.de/download/) and [mpg123 copying terms](vendor/stream/mpg123-COPYING.txt).
- [wasm-media-encoders 0.7.0](https://registry.npmjs.org/wasm-media-encoders/-/wasm-media-encoders-0.7.0.tgz) supplies `dist/esnext/index.mjs` as `vendor/stream/encoder.js`. Only the MP3 encoder is invoked. See [encoder sources and build](https://github.com/arseneyr/wasm-media-encoders), [MIT licence](vendor/stream/encoder-LICENSE.txt), [LAME sources](https://lame.sourceforge.io/download.php) and [LAME copying terms](vendor/stream/lame-COPYING.txt). The package also includes an unused Ogg/Vorbis encoder. See [Xiph.org libraries and licences](https://www.xiph.org/downloads/).

These two bundles are unmodified files from the linked npm archives, verified against their npm SHA-512 integrity values. To reproduce them, extract the named files from the versioned archives and copy them to the paths above.
