# syntax=docker/dockerfile:1
# Presidio analyzer with a multilingual name model. Build context: the repository root.
# The official image only understands English. Small per-language spaCy models redacted ordinary
# words ("Edge", "Error", "Gracias") in about a quarter of the evaluation reports, so names come
# from a multilingual transformer instead (see docs/spike-results.md).

FROM mcr.microsoft.com/presidio-analyzer:2.2.362

# AFL-3.0. Pinned so that the image does not change under us.
ARG NER_MODEL=Davlan/distilbert-base-multilingual-cased-ner-hrl
ARG NER_REVISION=d421f57d5b1d36b375408588669e9340f9b11a89

USER root
RUN pip install torch --index-url https://download.pytorch.org/whl/cpu \
    && pip install transformers spacy_huggingface_pipelines \
    && python -m spacy download en_core_web_sm \
    && python -c "from huggingface_hub import snapshot_download as d; d('${NER_MODEL}', revision='${NER_REVISION}', local_dir='/app/ner', allow_patterns=['*.json', '*.txt', 'model.safetensors'])"
USER presidio

COPY deploy/presidio/nlp.yaml deploy/presidio/analyzer.yaml deploy/presidio/recognizers.yaml /app/antibug/
ENV NLP_CONF_FILE=antibug/nlp.yaml \
    ANALYZER_CONF_FILE=antibug/analyzer.yaml \
    RECOGNIZER_REGISTRY_CONF_FILE=antibug/recognizers.yaml \
    HF_HUB_OFFLINE=1
