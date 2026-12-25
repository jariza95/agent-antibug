# syntax=docker/dockerfile:1
# `decider` image (Strands Decider). Build context: the repository root.
#
#   CPU: DECIDER_REQUIREMENT=strands-decider         TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
#   GPU: DECIDER_REQUIREMENT=strands-decider[cuda]   TORCH_INDEX_URL=   (CUDA wheels from PyPI)
#
# The start command is defined by docker-compose.yml:
#   strands-decider serve $DECIDER_MODEL --host 0.0.0.0 --port 8000 --device cpu|cuda

ARG PYTHON_VERSION=3.12

FROM python:${PYTHON_VERSION}-slim-bookworm AS build
ARG DECIDER_REQUIREMENT=strands-decider
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"
# On CPU, torch is installed from the CPU index to avoid several GB of CUDA libraries.
RUN if [ -n "${TORCH_INDEX_URL}" ]; then \
      pip install torch torchvision --index-url "${TORCH_INDEX_URL}"; \
    fi \
    && pip install "${DECIDER_REQUIREMENT}"

FROM python:${PYTHON_VERSION}-slim-bookworm AS runtime
ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/home/decider/.cache/huggingface
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin decider \
    && mkdir -p "${HF_HOME}" \
    && chown -R decider:decider /home/decider
COPY --from=build /opt/venv /opt/venv
COPY --chmod=0755 deploy/decider/entrypoint.sh /usr/local/bin/decider-entrypoint
# Used by the CPU service: see the comment in the file. The mode also applies to the
# new folder, which needs the execute bit.
COPY --chmod=0755 deploy/decider/serve_cpu.py /opt/antibug/serve_cpu.py
# Tolerates CRLF line endings if the repository was checked out on Windows.
RUN sed -i 's/\r$//' /usr/local/bin/decider-entrypoint
USER decider
WORKDIR /home/decider
EXPOSE 8000
ENTRYPOINT ["decider-entrypoint"]
CMD ["strands-decider", "serve", "StrandsAgents/strands-decider-E2B-gemma4-v2-2611", "--host", "0.0.0.0", "--port", "8000", "--device", "cpu"]
