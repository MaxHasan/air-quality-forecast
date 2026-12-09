# Throwaway Linux box for the autofit spin (PriorLabs/autofit is Linux/macOS only).
#
# Autofit's agent runs shell commands without approval, so it gets a container
# that can see one data folder and nothing else: not the repo, not .env.local,
# not the host's ~/.claude.
#
# Build:  docker build -t autofit-spin -f scripts/experiments/autofit.Dockerfile scripts/experiments
# Home:   mount the named volume `autofit-home` at /home/af. It keeps the Claude
#         and TabPFN sign-ins and ~/.autofit/sessions between containers. Every
#         tool is installed OUTSIDE /home so the volume never shadows a binary.

FROM python:3.12-slim-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# uv 0.13.10 (2026-11-24); autofit needs >= 0.11.
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /uvx /usr/local/bin/

# Claude Code 2.1.332 (2026-11-24); autofit needs >= 2.1.328. The native
# installer writes to ~/.local, so copy the binary to a system path.
ENV DISABLE_AUTOUPDATER=1
RUN curl -fsSL https://claude.ai/install.sh | bash -s 2.1.332 \
 && cp -L /root/.local/bin/claude /usr/local/bin/claude \
 && rm -rf /root/.local /root/.claude /root/.claude.json \
 && claude --version

# Autofit v0.1.2, the install line from its README, pinned to the tag.
ENV UV_TOOL_DIR=/opt/uv-tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_PYTHON_PREFERENCE=only-system
RUN uv tool install --exclude-newer "2 days" \
      "git+https://github.com/PriorLabs/autofit@v0.1.2#subdirectory=plugins/autofit" \
 && autofit --help > /dev/null

RUN useradd --create-home --uid 1000 af
USER af
WORKDIR /work
