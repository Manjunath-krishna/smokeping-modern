# Beta release plan

| Stage | How to verify completion |
| --- | --- |
| Local candidate | Build both roles from this checkout. On empty volumes create an operator and a first host, then verify a plotted sample. Run the candidate and lifecycle checks described below. |
| Public candidate | Push reviewed source to the project-owned repository. Dispatch the candidate workflow for a versioned RC. Verify anonymous pulls of both digests and record them alongside the source revision. |
| Demo and support | Host the synthetic demo on the chosen hostname. Check isolation on the hosted deployment, enable Issues and private vulnerability reporting, and confirm a maintainer receives requests. |
| Independent evaluation | Ask five new operators to install and diagnose an incident. Record time to first sample, assistance required, interpretation of hop evidence, and whether a second operator can restore a backup. |
| Platform and delivery checks | Test the exact digest on a physical phone and with a screen reader. Record delivery to designated external SMTP, Telegram, Teams and webhook test destinations. Verify additional architectures before listing them as supported. |

## Repeatable checks

With two distinct releases locally available, supply the collector and dashboard image references for each release.

```sh
python3 modern-ui/release/verify-candidate.py "$COLLECTOR" --dashboard "$DASHBOARD" --local
python3 modern-ui/release/verify-lifecycle.py "$OLD_COLLECTOR" "$COLLECTOR" --previous-dashboard "$OLD_DASHBOARD" --candidate-dashboard "$DASHBOARD"
docker compose -f modern-ui/release/demo/compose.yaml up -d --build
python3 modern-ui/release/verify-demo.py
```

Omit `--local` when verifying registry access. The lifecycle check creates temporary projects, validates stored measurements and traceroute history after each transition, and removes its own test volumes.
