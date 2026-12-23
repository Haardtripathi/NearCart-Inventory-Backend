# Run this backend locally on a file database

No live service is touched: `.env.test` holds only dummy values, and the variables set below win over it.
Run everything from this folder. Use your own database file name (`DB_FILE`) and port so two agents never share one.

```bash
cd /home/kakarot/Projects/NearCart-App/.worktrees/inv-backend

export DB_FILE="$PWD/local-run.db"          # *.db is ignored by git; pick your own name
export PORT=5111
export DOTENV_CONFIG_PATH=.env.test NODE_ENV=development \
  DATABASE_URL="file:$DB_FILE" DATABASE_AUTH_TOKEN= \
  REDIS_URL= UPSTASH_REDIS_REST_URL= UPSTASH_REDIS_REST_TOKEN=

# Once per database file: tables (about 15 s), then demo shops and today's catalog (about 60 s)
node node_modules/prisma/build/index.js db push --schema=./prisma/schema.prisma 2>&1 | cat
node --import tsx prisma/seed.ts 2>&1 | cat

# Start (about 10 to 20 s until it answers). Keep the "| cat": node is a snap here and dies when
# its output goes straight to a file.
node --import tsx src/server.ts 2>&1 | cat
```

- Base URL: `http://localhost:5111/api` (from an Android emulator `http://10.0.2.2:5111/api`).
- Check it: `curl -s localhost:5111/api/platform/industries`
- `localhost` and `127.0.0.1` web pages on any port are allowed.
- To start again with an empty database, stop the server and delete the `DB_FILE`.
- Marketplace endpoints (`/api/internal/marketplace/...`) need the header
  `X-Internal-Service-Token: test-only-marketplace-internal-token`.

## Logins from the seed (all with password `StrongPassword123`)

| Login | Role | Shop |
|---|---|---|
| `grocery.admin@nearcart.local` | ORG_ADMIN | NearCart Grocery Demo |
| `grocery.manager@nearcart.local` | MANAGER | NearCart Grocery Demo |
| `grocery.staff@nearcart.local` | STAFF (can look, cannot add) | NearCart Grocery Demo |
| `pharmacy.manager@nearcart.local` | MANAGER | NearCart Pharmacy Demo |
