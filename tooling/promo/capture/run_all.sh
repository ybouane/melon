#!/bin/zsh
source /tmp/promo/cap.sh
P=/tmp/promo/walls; W=/tmp/promo/work
RH=/private/tmp/promo/remote-home
sp(){ local all=("Lisbon Trip|🌴|F2994A|$PROJ/lisbon-trip" "Kiln & Co.|🏺|C06A4D|$PROJ/kiln-store" "Tideline|📈|3B82F6|$PROJ/tideline-app" "Launch Marketing|📣|E24C7C|$PROJ/marketing" "The Long Frost|📖|7A5AD8|$PROJ/the-long-frost" "prod-eu-1 · Orchard API|🖥️|2F8F83|$RH/orchard-api|prod-eu-1")
  local out="${all[$1]}"; local lim=5; [ $1 -eq 6 ] && lim=6; for i in 1 2 3 4 5 6; do [ $i -ne $1 ] && [ $i -le $lim ] && out="$out"$'\n'"${all[$i]}"; done; echo "$out"; }
one(){ n=$1; wp=$2; first=$3; shift 3; wall $P/thumb-1920-$wp.png; launch c$n "$(sp $first)" "$@"; shot $W/c$n.png; }
# 1 Spaces — Lisbon trip
TABS=$'*https://en.wikipedia.org/wiki/Lisbon\n*https://www.timeout.com/lisbon\n*https://www.visitlisboa.com/en\nhttps://www.lonelyplanet.com/portugal/lisbon\nhttps://www.cp.pt/passageiros/en\nhttps://www.pasteisdebelem.pt/en/\nhttps://www.openstreetmap.org/#map=14/38.7139/-9.1394' UIB="glass dark see=0.9" SETTLE=20 one 1 1168050 1
# 2 Glass — marketing, light
TABS=$'*https://www.producthunt.com\n*https://plausible.io\n*https://buffer.com\nhttps://blog.hubspot.com/marketing\nhttps://mailchimp.com/resources/\nhttps://plausible.io/' UIB="glass light see=0.95" SETTLE=20 one 2 1130463 4
# 8 Privacy — Settings > Privacy over a real page
TABS=$'*https://www.gutenberg.org\n*https://reedsy.com/blog/\nhttps://en.wikipedia.org/wiki/Self-publishing\nhttps://en.wikipedia.org/wiki/End-to-end_encryption' UIB="glass dark see=0.9" SETTLE=22 one 8 1168050 5 --melon-open-settings --melon-settings-pane privacy
# 3 Tools — Tideline
TABS=$'*https://github.com/calcom/cal.com\n*https://news.ycombinator.com\nhttps://www.postgresql.org/docs/current/\nhttps://docs.stripe.com/billing/subscriptions/usage-based' TOOLS="editor?path=api/src/billing/usage.ts;terminal?command=export PS1='➜ tideline %25# ' %26%26 clear %26%26 git log --oneline -3 %26%26 git status --short;git?path=api/src/billing/usage.ts" UIB="glass dark see=0.9" SETTLE=22 one 3 1374181 3
# 4 Agents — Kiln & Co., the real Agents tool on an imported Claude session
AGENT=c0ffee00-1111-4222-8333-444455556666 TABS=$'*https://github.com/vercel/commerce\n*https://docs.stripe.com/payments/checkout\nhttps://nextjs.org/docs\nhttps://shopify.dev/docs' UIB="glass dark see=0.9" SETTLE=26 one 4 1351306 2
# 5 Servers — a remote Space (fake ssh to this Mac)
SSHBIN=/tmp/promo/ssh-fake TABS=$'https://nginx.org/en/docs/\nhttps://www.postgresql.org/docs/' TOOLS='terminal?command=~/status;files' FRAME=150,450,1500,600 UIB="glass dark see=0.9" SETTLE=26 one 5 941959 6
# 7 Open source — the clean Melon repo
wall $P/thumb-1920-1351305.png
TABS=$'*https://github.com/ungoogled-software/ungoogled-chromium\nhttps://www.chromium.org/\nhttps://www.apache.org/licenses/LICENSE-2.0' TOOLS="editor?path=core/src/secure/vault.ts;files;terminal?command=export PS1='➜ melon %25# ' %26%26 clear %26%26 git log --oneline -6" UIB="glass dark see=0.9" SETTLE=26 launch c7 "Melon|🍉|4F9D52|/tmp/melon-rewrite"; shot $W/c7.png
cleanup; echo ALLDONE
