# Deploy

Tissue needs the **Workers Paid** plan ($5 a month). The free plan gives a request 10 ms of processor time, and drawing one design takes about 30.
It also needs R2 switched on for your account: dashboard, **Storage & databases > R2**. R2 asks for a payment method, also for its free amount.

## With the button

The button in the README copies this repository to your GitHub or GitLab account, makes the two buckets, asks for `TISSUE_TOKEN` and deploys.
The token is the password of your boards: 24 characters or more that nobody can guess. `openssl rand -hex 24` makes one.

## From your own computer

Needs Node 22 or newer.

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create tissue-pictures
npx wrangler r2 bucket lifecycle add tissue-pictures old-pictures --expire-days 90
npx wrangler r2 bucket create tissue-images
```

The first bucket is for pictures that Tissue draws, all of which can be drawn again, so the rule is only a safety net. The second one has the
images you upload: give it **no** such rule. Keep both private. `--location` (`apac`, `weur`, `eeur`, `wnam`, `enam`, `oc`) puts a bucket near you.

The first deploy needs the token in a file, as a secret cannot be set before the Worker is there:

```sh
( umask 077; printf 'TISSUE_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env.first )
npm run deploy -- --secrets-file .env.first
cat .env.first     # keep the token in your password manager, then:
rm .env.first
```

Wrangler prints the address, `https://tissue.<you>.workers.dev`. Open it and sign in. After that, `npm run deploy` is enough.

Check it in under a minute. This makes a board and a project of its own and deletes them again:

```sh
TISSUE_TOKEN=... node tools/check-deploy.mjs --url https://tissue.<you>.workers.dev
```

## What is made in your account

- The Worker `tissue`, with its `workers.dev` address and the secret `TISSUE_TOKEN`.
- Durable Objects: `Board`, one for each board, with its files in SQLite, and `BoardIndex`, the list of boards.
- The R2 buckets `tissue-pictures` and `tissue-images`.
- Rate limits for sign-ins and view-only links, and Workers Logs. The token is never logged.

## Everyday things

- **Update:** in your clone, `git pull`, `npm install`, `npm run deploy`. Your boards stay. I have not tried updating the copy that the button makes yet.
- **Change the token:** `npx wrangler secret put TISSUE_TOKEN`. This signs everybody out.
- **Go back to an older version:** `npx wrangler rollback`. It changes the code, not the boards.
- **Remove everything:** delete your boards first, which empties the buckets, then `npx wrangler delete` and
  `npx wrangler r2 bucket delete tissue-pictures`, and the same for `tissue-images`. **This deletes all boards for good.**
- **A hard stop for the bill:** set spending limits for Workers and Durable Objects in the dashboard.

## What it costs

Cloudflare's prices of December 2026: [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), [R2](https://developers.cloudflare.com/r2/pricing/).

| What | In the $5 a month | After that |
|---|---|---|
| Worker requests | 10 million | $0.30 a million |
| Processor time | 30 million ms | $0.02 a million ms |
| Durable Object requests | 1 million | $0.15 a million |
| Durable Object running time | 400,000 GB-s | $12.50 a million GB-s |
| Rows written | 50 million | $1.00 a million |
| Data in Durable Objects | 5 GB | $0.20 a GB |
| Data in R2 | 10 GB | $0.0185 a GB |
| Writes to R2 | 1 million | $4.50 a million |

An agent's call takes 3 to 4 Durable Object requests, so by my maths the $5 cover about 250,000 calls a month, 2 million are
about $6 in total and 3 million about $11. That comes from the code and the price list, with half of the calls being changes. A board that nobody uses costs only its storage, also with its page open. Two boards that never rest for a whole
month are more than the running time in the plan.

## Optional: visitors' pictures from Cloudflare's cache

Without this everything works, but only about 30 new viewers a minute can load a board of 100 designs through one view-only link at full speed. A second small Worker,
`tissue-pictures` (`src/front.ts`), gives those pictures from the cache. Each Worker names the other, so the order matters:

1. Deploy `tissue` as above.
2. `npm run build && npx wrangler deploy -c wrangler.pictures.jsonc`. It prints the Worker's address.
3. In `wrangler.jsonc`, uncomment `services` and `PICTURES_URL`, set `PICTURES_URL` to that address, and deploy `tissue` again.

I have not run this one in production yet. To switch it off, comment `PICTURES_URL` out and deploy; keep `services` for two more hours, so that
withdrawn links still leave the cache.

## Optional: uploaded images only in R2

Every uploaded image is copied to `tissue-images`, and the board's SQLite keeps it too. `IMAGES_LEAVE_SQLITE` set to `"yes"` in `wrangler.jsonc` lets
images leave SQLite about a day after their last use, which is cheaper for boards with many photos. Before you switch, run this until it says
`mismatches: 0; boards not done: 0`:

```sh
TISSUE_TOKEN=... node tools/images.mjs copy --url https://tissue.<you>.workers.dev
```

To go back, set it to `"no"`, deploy, and run `node tools/images.mjs back --url ...` until it says that all images are in SQLite. I have not
switched it on in production yet.
