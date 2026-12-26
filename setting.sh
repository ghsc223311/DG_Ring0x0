#!/usr/bin/env bash
set -euo pipefail
set +x
cd -- "$(dirname -- "$0")"
source scripts/require-root.sh
check_runtime_node
umask 077
model_settings() {
    node --env-file-if-exists=.env --import tsx scripts/model-settings.ts "$@"
}
usage() {
    echo '用法  ./setting.sh [--show | --providers | --list [provider] | --use provider/model | --custom BaseURL model-id | --reset]'
    echo '金鑰在終端隱藏輸入，也可透過標準輸入傳入。--reset 恢復 PI 預設並清除專案模型金鑰。'
}
case "${1:-}" in
    --help|-h) usage; exit ;;
    --show|--providers|--list) model_settings "$@"; exit ;;
    --reset) model_settings --reset ;;
    "")
        [[ -t 0 ]] || { usage; exit 2; }
        model_settings --show || true
        echo '1  選擇 PI 模型並設定金鑰'
        echo '2  使用 OpenAI 相容接口'
        echo '3  清除專案設定，恢復 PI'
        read -r -p '選擇（直接 Enter 保持不變）> ' mode
        case "$mode" in
            1) model_settings --providers
               read -r -p '供應商 > ' provider
               [[ -n "$provider" ]] || exit 2
               model_settings --list "$provider"
               read -r -p '模型 ID 或完整名稱 > ' id
               [[ "$id" == "$provider/"* ]] || id="$provider/$id"
               exec ./setting.sh --use "$id" ;;
            2) read -r -p 'Base URL（例如 https://example.com/v1）> ' url
               read -r -p '模型 ID > ' id
               exec ./setting.sh --custom "$url" "$id" ;;
            3) exec ./setting.sh --reset ;;
            "") exit ;;
            *) usage; exit 2 ;;
        esac ;;
    --use|--custom)
        if [[ "$1" == --custom && $# == 3 ]]; then
            name="dg-openai/$3"; url=$2; prompt='獨立 API Key'
        elif [[ "$1" == --use && $# == 2 && "$2" != dg-openai/* ]]; then
            name=$2; url=; prompt='API Key（留空沿用 PI 或 .env 的憑證）'
        else usage; exit 2; fi
        if [[ -t 0 ]]; then
            IFS= read -rs -p "$prompt > " secret
            echo
            printf '%s' "$secret" | model_settings --save "$name" "$url"
            unset secret
        else
            model_settings --save "$name" "$url"
        fi ;;
    *) usage; exit 2 ;;
esac
echo '已運行的背景服務請用 ./restart.sh 重新載入，互動 CLI 請重新開啟。'
