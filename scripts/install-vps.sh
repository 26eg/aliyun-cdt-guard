#!/usr/bin/env bash
# Aliyun CDT Guard - One-Command Isolated Linux VPS Installer (x86_64 / arm64)
# License: MIT (see LICENSE in repository root)
#
# Usage:
#   Install:   curl -fsSL https://raw.githubusercontent.com/26eg/aliyun-cdt-guard/main/scripts/install-vps.sh | sudo bash
#   Update:    sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --update
#   Uninstall: sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --uninstall   (keeps config & DB)
#   Purge:     sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --purge       (removes everything)

set -euo pipefail

APP_NAME="aliyun-cdt-guard"
SERVICE_USER="cdtguard"
INSTALL_DIR="/opt/${APP_NAME}"
CONFIG_DIR="/etc/${APP_NAME}"
DATA_DIR="/var/lib/${APP_NAME}"
ENV_FILE="${CONFIG_DIR}/.env"
SERVICE_FILE="/etc/systemd/system/${APP_NAME}.service"
NODE_VERSION="v22.18.0"
REPO_URL="${REPO_URL:-https://github.com/26eg/aliyun-cdt-guard.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"

ACTION="install"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --update) ACTION="update"; shift ;;
    --uninstall) ACTION="uninstall"; shift ;;
    --purge) ACTION="purge"; shift ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --branch) REPO_BRANCH="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash ...)" >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "${ARCH_RAW}" in
  x86_64|amd64) NODE_ARCH="x64" ;;
  aarch64|arm64) NODE_ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: ${ARCH_RAW}" >&2; exit 1 ;;
esac

stop_and_remove_service() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop "${APP_NAME}" 2>/dev/null || true
    systemctl disable "${APP_NAME}" 2>/dev/null || true
    rm -f "${SERVICE_FILE}"
    systemctl daemon-reload || true
  fi
}

if [[ "${ACTION}" == "uninstall" ]]; then
  stop_and_remove_service
  rm -rf "${INSTALL_DIR}"
  echo "[OK] Removed systemd service and isolated runtime/app directory: ${INSTALL_DIR}"
  echo "[INFO] Preserved config (${CONFIG_DIR}) and database (${DATA_DIR})."
  echo "       Run with --purge to remove config, database, and system user '${SERVICE_USER}'."
  exit 0
fi

if [[ "${ACTION}" == "purge" ]]; then
  stop_and_remove_service
  rm -rf "${INSTALL_DIR}" "${CONFIG_DIR}" "${DATA_DIR}"
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    userdel "${SERVICE_USER}" 2>/dev/null || deluser "${SERVICE_USER}" 2>/dev/null || true
  fi
  echo "[OK] Completely purged ${APP_NAME} (service, ${INSTALL_DIR}, ${CONFIG_DIR}, ${DATA_DIR}, user ${SERVICE_USER})."
  exit 0
fi

ensure_tools() {
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=(curl)
  command -v git >/dev/null 2>&1 || missing+=(git)
  command -v tar >/dev/null 2>&1 || missing+=(tar)
  command -v xz >/dev/null 2>&1 || missing+=(xz)
  command -v openssl >/dev/null 2>&1 || missing+=(openssl)
  [[ ${#missing[@]} -eq 0 ]] && return 0

  echo "Installing missing prerequisite tools: ${missing[*]}..."
  if command -v apt-get >/dev/null 2>&1; then
    local pkgs=()
    for cmd in "${missing[@]}"; do
      [[ "${cmd}" == "xz" ]] && pkgs+=(xz-utils) || pkgs+=("${cmd}")
    done
    apt-get update -qq && apt-get install -y -qq "${pkgs[@]}" ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q "${missing[@]}" ca-certificates
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q "${missing[@]}" ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache "${missing[@]}" ca-certificates bash shadow
  else
    echo "Please install missing tools manually: ${missing[*]}" >&2
    exit 1
  fi
}

install_isolated_node22() {
  local target_bin="${INSTALL_DIR}/node/bin/node"
  if [[ -x "${target_bin}" ]] && [[ "$("${target_bin}" -v 2>/dev/null || true)" == "${NODE_VERSION}" ]]; then
    return 0
  fi
  echo "Installing isolated Node.js ${NODE_VERSION} (${NODE_ARCH}) into ${INSTALL_DIR}/node..."
  rm -rf "${INSTALL_DIR}/node"
  mkdir -p "${INSTALL_DIR}/node"
  local tarball="node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  local tmp_tar
  tmp_tar="$(mktemp "/tmp/${APP_NAME}-node.XXXXXX.tar.xz")"
  curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${tarball}" -o "${tmp_tar}"
  tar -xJf "${tmp_tar}" -C "${INSTALL_DIR}/node" --strip-components=1
  rm -f "${tmp_tar}"
}

ensure_service_user() {
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    return 0
  fi
  local nologin_shell="/usr/sbin/nologin"
  [[ -x "${nologin_shell}" ]] || nologin_shell="/sbin/nologin"
  [[ -x "${nologin_shell}" ]] || nologin_shell="/bin/false"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell "${nologin_shell}" "${SERVICE_USER}"
  elif command -v adduser >/dev/null 2>&1; then
    adduser -S -D -H -s "${nologin_shell}" "${SERVICE_USER}"
  else
    echo "Cannot create system user ${SERVICE_USER}" >&2
    exit 1
  fi
}

ensure_tools
mkdir -p "${INSTALL_DIR}" "${CONFIG_DIR}" "${DATA_DIR}"
install_isolated_node22
ensure_service_user

if [[ -d "${INSTALL_DIR}/app/.git" ]]; then
  echo "Updating repository in ${INSTALL_DIR}/app..."
  git -C "${INSTALL_DIR}/app" fetch origin "${REPO_BRANCH}"
  git -C "${INSTALL_DIR}/app" checkout "${REPO_BRANCH}"
  git -C "${INSTALL_DIR}/app" reset --hard "origin/${REPO_BRANCH}"
else
  echo "Cloning ${REPO_URL} (${REPO_BRANCH}) into ${INSTALL_DIR}/app..."
  rm -rf "${INSTALL_DIR}/app"
  git clone --depth 1 --branch "${REPO_BRANCH}" "${REPO_URL}" "${INSTALL_DIR}/app"
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  GEN_PASS="${ADMIN_PASSWORD:-$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 20)}"
  GEN_ENC="$(openssl rand -hex 32)"
  cat > "${ENV_FILE}" <<EOF
HOST=127.0.0.1
PORT=8787
DB_PATH=${DATA_DIR}/cdt-guard.db
ADMIN_PASSWORD=${GEN_PASS}
ADMIN_PATH=auto
ENCRYPTION_KEY=${GEN_ENC}
POLL_INTERVAL_MINUTES=5
MODE=simulate
ALIYUN_SITE=intl
EOF
  chmod 600 "${ENV_FILE}"
  echo "Generated initial config at ${ENV_FILE}"
  echo "Initial ADMIN_PASSWORD=${GEN_PASS}"
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}" "${CONFIG_DIR}"
chown -R root:root "${INSTALL_DIR}"
chmod 750 "${CONFIG_DIR}" "${DATA_DIR}"
chmod 600 "${ENV_FILE}"

NODE_EXEC="${INSTALL_DIR}/node/bin/node"

if command -v systemctl >/dev/null 2>&1; then
  cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=Aliyun CDT Guard (Isolated Monitor & Circuit Breaker)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}/app
Environment=ENV_FILE=${ENV_FILE}
ExecStart=${NODE_EXEC} --disable-warning=ExperimentalWarning --experimental-transform-types src/node-server.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}
ReadOnlyPaths=${INSTALL_DIR} ${CONFIG_DIR}

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now "${APP_NAME}"
  sleep 2
  echo ""
  echo "=== ${APP_NAME} installed (isolated runtime + user '${SERVICE_USER}') ==="
  journalctl -u "${APP_NAME}" -n 15 --no-pager || true
  echo ""
  echo "Secret entry URL is shown above. Edit ${ENV_FILE} if needed, then run: systemctl restart ${APP_NAME}"
else
  echo "systemd not detected. Start manually as ${SERVICE_USER} with:"
  echo "  ENV_FILE=${ENV_FILE} ${NODE_EXEC} --disable-warning=ExperimentalWarning --experimental-transform-types ${INSTALL_DIR}/app/src/node-server.ts"
fi
