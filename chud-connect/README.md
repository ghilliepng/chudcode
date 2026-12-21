# Chud Connect (Cloudflare Workers + D1)

Native **Chud Code Account** & machine discovery broker so your iPhone/Android Home Screen PWA stays on **one permanent URL forever** (`https://chud-connect.<your-subdomain>.workers.dev`) even when your PC's `cloudflared` tunnel URL changes across restarts or reboots.

## 1-Time Deploy ($0/mo Free Tier)

```powershell
cd chud-connect
npm install
npx wrangler login
npx wrangler d1 create chud-connect-db
```

Copy `wrangler.toml.example` to `wrangler.toml`, paste the `database_id` printed by `wrangler d1 create` into `wrangler.toml`, then initialize the D1 tables and deploy:

```powershell
npm run db:init:remote
npm run deploy
```

You'll get your permanent HTTPS URL: `https://chud-connect.<your-subdomain>.workers.dev`!

## Locking down signups (Personal Use)
Once you've created your Chud Code Account, set `ALLOW_SIGNUPS = "false"` in `wrangler.toml` and run `npm run deploy` again so nobody else can register on your Worker.
