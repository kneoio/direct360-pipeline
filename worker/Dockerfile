# RunPod Serverless worker: worker/handler.py runs worker/render.js for each job.
# Build from this repo's root: docker build -f worker/Dockerfile .
# The pipeline has no npm dependencies, so there is no npm install.

# manifest.json: the commit this image is built from, {"pipeline": "<commit>"} (src/version.js pipelineCommit),
# logged at the start of every job. Only this stage sees .git; with no .git the build fails.
FROM debian:bookworm-slim AS manifest
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
COPY .git /src/.git
RUN printf '{"pipeline":"%s"}\n' "$(git -c safe.directory='*' -C /src rev-parse --short=7 HEAD)" > /manifest.json \
 && grep -Eq '"pipeline":"[0-9a-f]{7}"' /manifest.json

# gpmf2json is GoPro's gpmf-parser (tag v2.2.1, MIT or Apache-2.0). The
# licenses are copied into the runtime image; sources live in worker/gpmf.
FROM debian:bookworm-slim AS gpmf
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev make \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY worker/gpmf /src
RUN make

# The GPU stitch, used when the endpoint sets D360_STITCH_ENGINE=gpu. PTX only, so
# the driver compiles the kernels for whatever card the worker has.
FROM debian:bookworm-slim AS gpustitch
RUN sed -i 's/Components: main/Components: main contrib non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends nvidia-cuda-toolkit nvidia-cuda-dev g++ libavcodec-dev libavformat-dev libavutil-dev pkg-config \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY gpu-stitch /src
RUN nvcc -O3 --std=c++17 --cudart static -arch=compute_75 -code=compute_75 -x cu main.cu -o gpu-stitch -lavformat -lavcodec -lavutil
RUN gcc -shared -fPIC -O2 -o libnvenc_one_gpu.so nvenc_one_gpu.c -ldl

# FFmpeg 9 for GPU final renders only (src/gpuRender.js needs v360_vulkan, which Debian's ffmpeg lacks).
# A pinned build: the angle conventions of v360_vulkan could change between versions.
# Test NVENC on a RunPod GPU before moving it: a newer build can need a newer driver than the workers have
# (the August to November 2026 ones need 610+). This is a daily build, deleted after about 14 days: move to a
# month-end one (kept about two years) once tested.
FROM debian:bookworm-slim AS ffmpeg9
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN curl -sSfL --http1.1 --retry 5 --retry-all-errors -o /tmp/ff.tar.xz https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-29-12-42/ffmpeg-n9.1-69-g8cae55430e-linux64-gpl-9.1.tar.xz \
 && echo 'ad0c9e2a015ce1643316ed990c4cf0dc1218ef2b5608047697c0fee842bc3f7c  /tmp/ff.tar.xz' | sha256sum -c \
 && mkdir -p /opt/ffmpeg9 \
 && tar -xf /tmp/ff.tar.xz -C /opt/ffmpeg9 --strip-components=1

FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates aria2 tini libvulkan1 libgl1 libegl1 \
 && pip3 install --no-cache-dir --break-system-packages 'runpod==1.12.0' \
 && rm -rf /var/lib/apt/lists/*
# The info overlay needs ffmpeg's `ass` filter (libass). Debian's ffmpeg has it; fail the
# build if a different package ever drops it. The font it draws with is lib/fonts/DejaVuSansMono.ttf.
RUN ffmpeg -hide_banner -filters 2>/dev/null | grep -Eq '^ *[A-Z.]+ +ass +V->V'
COPY --from=gpmf /src/gpmf2json /usr/local/bin/gpmf2json
ENV GPMF2JSON=/usr/local/bin/gpmf2json
COPY --from=gpmf /src/third_party/gpmf-parser/LICENSE-MIT /usr/local/share/gpmf-parser/LICENSE-MIT
COPY --from=gpmf /src/third_party/gpmf-parser/LICENSE-APACHE /usr/local/share/gpmf-parser/LICENSE-APACHE
COPY --from=gpmf /src/third_party/gpmf-parser/LICENSE.txt /usr/local/share/gpmf-parser/LICENSE.txt
COPY --from=gpustitch /src/gpu-stitch /usr/local/bin/gpu-stitch
COPY --from=gpustitch /src/libnvenc_one_gpu.so /usr/local/lib/libnvenc_one_gpu.so
COPY --from=ffmpeg9 /opt/ffmpeg9/bin/ffmpeg /opt/ffmpeg9/bin/ffmpeg
RUN /opt/ffmpeg9/bin/ffmpeg -hide_banner -filters 2>/dev/null | grep -q v360_vulkan
# Asks the NVIDIA runtime for the video decode and encode libraries too.
ENV NVIDIA_DRIVER_CAPABILITIES=all
WORKDIR /app
COPY package.json LICENSE ./
COPY src ./src
COPY lib ./lib
COPY worker ./worker
COPY --from=manifest /manifest.json ./manifest.json
RUN test -s /app/lib/fonts/DejaVuSansMono.ttf
RUN test -s /app/lib/fonts/Orbitron-Variable.ttf
# tini reaps grandchildren ffmpeg leaves behind when the job is killed.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python3", "-u", "/app/worker/handler.py"]
