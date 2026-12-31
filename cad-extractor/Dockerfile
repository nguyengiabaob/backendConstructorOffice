# Stage 1: Build GNU LibreDWG (dwg2dxf) from pinned official release tarball
FROM debian:bookworm-slim AS libredwg-builder

ARG LIBREDWG_VERSION=0.13.3
ARG LIBREDWG_SHA256=83f1f6e78a744777a481ff4520e4cef3f8ac4b2c1c25671077ca12fe81e8816e

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    autoconf \
    automake \
    libtool \
    pkg-config \
    texinfo \
    curl \
    ca-certificates \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/build
RUN curl -fsSL "https://ftp.gnu.org/gnu/libredwg/libredwg-${LIBREDWG_VERSION}.tar.xz" -o libredwg.tar.xz \
    && echo "${LIBREDWG_SHA256}  libredwg.tar.xz" | sha256sum -c - \
    && tar -xf libredwg.tar.xz \
    && cd "libredwg-${LIBREDWG_VERSION}" \
    && ./configure --disable-bindings \
    && make -j"$(nproc)" \
    && make install \
    && ldconfig \
    && dwg2dxf --version

# Stage 2: Minimal Python runtime with LibreDWG CLI + ezdxf FastAPI sidecar
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MPLBACKEND=Agg

RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

COPY --from=libredwg-builder /usr/local/bin/dwg2dxf /usr/local/bin/dwg2dxf
COPY --from=libredwg-builder /usr/local/lib/libredwg* /usr/local/lib/
RUN ldconfig && dwg2dxf --version

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY tcvn3_vni.py dxf_extractor.py app.py ./
COPY tests ./tests

RUN useradd --create-home --shell /bin/bash appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8000

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
