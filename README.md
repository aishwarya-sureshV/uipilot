# OmniQA

UI-automation SDK (`@omniqa/sdk`: cucumber-js + Playwright + TypeScript) plus a demo lane and a local demo app. Design: [docs/DESIGN.md](docs/DESIGN.md).

```bash
npm install && npx playwright install chromium
ollama pull qwen2.5vl:7b && ollama create omniqa-vl -f apps/demo/vision/Modelfile   # 4k ctx: 13GB/223s → 6.9GB/10s per read
(cd apps/demo/portal && flutter build web --no-web-resources-cdn)
DEMO_CAPTCHA_REJECT_FIRST=1 npm run demo:apps   # auth :4200, portal :4100
cp lanes/demo/.env.example lanes/demo/.env
npm run build

# foreground
npm test -w @omniqa/lane-demo
# detached + bounded verdict wait
node packages/sdk/dist/bin/omniqa.js run --lane lanes/demo --wait 600000
node packages/sdk/dist/bin/omniqa.js wait <runId> --lane lanes/demo --timeout 60000
```

Each run writes `lanes/demo/artifacts/<runId>/`: `run.log`, `omniqa.log`, `progress.ndjson`, `messages.ndjson`, `report.html`, `summary.{json,md}`, and a screenshot per failed journey.
