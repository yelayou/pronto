# Database choice for Pronto: stay on Supabase or move?

**Decided 2026-12-30: stay on Supabase.** See [ADR 0001](../adr/0001-stay-on-supabase.md).

Researched 2026-12-29. All prices are in USD and were read on that date from the vendor's own pages. Prices change, so check them again before you act on them. Source keys like [S1] point to the [Sources](#8-sources) list.

---

## 1. Decision

**Stay on Supabase.** Run production on the **Pro plan**, in **`ca-central-1` (Canada Central)**, and set the Vercel function region to **`yul1` (Montréal)** so the functions sit next to the database. No other option is clearly better for Pronto. Neon and Prisma Postgres have no Canadian region [N1][R2]. AWS RDS/Aurora costs more time to run, and Aurora also costs more money. PlanetScale is the only real alternative: it is cheaper ($5–15/month) and has a Montréal region [P2][P3]. But you would have to rewrite the data layer, and you would lose PostgREST and the Supabase tooling, to save about $20/month.

What would change this:
- **The project is on the Free plan.** Upgrade now. Free projects pause after 7 days of low activity and get no daily backups [S1][S7]. That is not acceptable for a live booking service.
- **The project is in a US region.** A project's region can't be changed [S2]. The quick fix is to point the Vercel function region at the database's region. That is legal under PIPEDA if you tell customers (see §5). The longer fix is a new `ca-central-1` project plus a dump and restore.
- **You need an uptime SLA or a SOC 2 report** for a customer or partner. Supabase only offers these on Team ($599/month) or Enterprise [S1][S9]. At that point, compare RDS or PlanetScale again.
- **Cost becomes the main concern** (Supabase Pro plus staging comes to about $35/month). Then PlanetScale PS-5 in `aws-ca-central-1` is the cheapest Canadian Postgres. Budget 2–4 days for the migration.

---

## 2. Pronto's requirements

- **Small and steady load.** Tens to low hundreds of bookings a day. Data will stay well under 1 GB for a long time.
- **Server-side only.** Vercel functions call Postgres. Today this goes over PostgREST via `supabase-js` with the service-role key: ~26 `.from()`/`.rpc()` call sites, 7 tables, 3 SQL functions, about 345 lines of plain SQL migrations.
- **Personal data of Ontario residents.** Phone numbers, names, addresses, coordinates, booking and incident history. This falls under PIPEDA (§5).
- **Must not sleep.** WhatsApp webhooks arrive at any time. A database that pauses or takes seconds to wake up hurts the customer reply.
- **Backups.** A daily backup is the minimum. PITR is nice to have, not required at this scale.
- **Staging plus production.**
- **Cost-sensitive.** A solo founder, so less ops work is better.
- **Least privilege (PRO-49).** The ability to run the app as a non-superuser role.

---

## 3. Comparison table

| | Supabase Pro | Neon (Launch) | PlanetScale Postgres | AWS RDS Postgres | Aurora Serverless v2 | Prisma Postgres | Convex |
|---|---|---|---|---|---|---|---|
| **Canadian region** | Yes, `ca-central-1` [S2] | **No** [N1] | Yes, `aws-ca-central-1` [P3] | Yes, `ca-central-1` [A1] | Yes, `ca-central-1` [A1] | **No** [R2] | Yes, 1.3× price [C1] |
| **Cheapest production tier** | $25/mo, includes Micro compute [S1] | Pay per use, no minimum. ~$10–20/mo at this load (§6) [N2] | $5/mo single node, $15 HA (us-east-1 prices) [P2] | ~$19/mo (t4g.micro + 20 GB) [A1] | ~$51/mo at 0.5 ACU minimum [A1] | $10/mo Starter [R1] | $0 Starter plus usage [C2] |
| **Sleeps when idle?** | Free: pauses after 7 days. Pro: never [S1][S7] | Scales to zero after 5 min on Launch, can be turned off [N2] | No | No | Optional. Resume takes ~15 s, 30 s+ after a day paused [A2] | Not stated | No |
| **Backups / PITR** | Daily, 7 days included. PITR +$100/mo for 7 days [S1][S3] | Restore window up to 7 days, $0.20/GB-mo [N2] | Backups included (2× disk). PITR not documented [P2] | Automated, 1–35 days, PITR included. Free up to DB size [A3] | Same as RDS | Daily 7 days, 24 h PITR on Starter [R1] | Not checked |
| **Uptime SLA** | Enterprise only [S9] | Scale plan only [N2] | Not stated [P2] | Not checked | Not checked | Not stated | Not checked |
| **SOC 2 report** | Team/Enterprise [S5] | Scale plan [N2] | Not checked | AWS (not checked) | AWS (not checked) | Not checked | Not checked |
| **DPA** | Yes, part of the ToS [S8] | Not checked | Not checked | AWS (not checked) | AWS (not checked) | Not checked | Not checked |
| **Staging / branching** | Branches $0.01344/h; second project ~$10/mo [S1] | 10 branches included [N2] | Each branch is its own billed cluster [P2] | A second instance | A second cluster | 1,000 DBs included [R1] | Deployments |
| **Serverless fit** | HTTP (PostgREST), no pooling needed | HTTP driver [N3] | TCP + pooling | TCP + pooling. No static Vercel IPs without $100/mo add-on [V6] | TCP or Data API | TCP, pooled endpoint [R2] | Own client |
| **Least-privilege role** | Custom roles possible. `postgres` is not a superuser [S6] | `--access read_write` roles [N4] | Standard Postgres | Standard Postgres | Standard Postgres | Not checked | N/A |
| **Migration effort from today** | None | Rewrite data layer (2–4 days) | Rewrite data layer (2–4 days) | Rewrite plus network/ops setup | Rewrite plus setup | Rewrite | Full rewrite, no SQL |

---

## 4. Findings per candidate

### Supabase (stay)

- **Region.** `ca-central-1` (Canada Central) is a selectable region. The region can't be changed after a project is created [S2].
- **Plans.** Free: 500 MB database, 2 active projects, "paused after 1 week" of low activity, no daily backups. Pro: from $25/month, includes $10 of compute credit (one Micro instance), 8 GB disk, 7-day daily backups, never paused. Extra projects cost from $10/month. Micro is $10/month (1 GB RAM) [S1]. Paused Free projects can be restored for up to a year [S7].
- **Backups.** Daily backups are physical. Free projects are told to export their own data with `supabase db dump` [S3]. PITR is a paid add-on on any compute size: ~$100/month for 7 days, with a 2-minute RPO [S3].
- **Branching.** Preview branches (deleted when the PR closes) and persistent branches (for staging), built from the repo's migrations [S4]. They cost $0.01344 per branch-hour [S1]. A persistent branch running all month is about $9.81.
- **SLA and compliance.** The 99.9% SLA is Enterprise only [S9]. Supabase is SOC 2 Type 2 and ISO 27001, but only Team and Enterprise customers can download the report [S5]. A DPA is part of the Terms of Service. It allows processing "anywhere that Supabase or its Sub-processors maintain facilities" [S8], so check the sub-processor list for what leaves the region (for example logs or support access).
- **Least privilege (PRO-49).** You can `create role ... with login` and grant only what the app needs. `postgres` is an admin but not a superuser [S6]. A custom role only helps if the app connects as that role. Today the app goes through PostgREST, and the secret/service key maps to `service_role`, which bypasses RLS [S10]. So PRO-49 means one of two things. Either (a) move to a direct `pg` connection with a limited role, or (b) keep PostgREST and write RLS policies or GRANTs for a non-bypass role. The roles page doesn't fully describe either path [S6]. That is an open question.
- **Key deprecation (action needed).** Supabase says it is "deprecating the `anon` and `service_role` keys in early 2027". The new `sb_secret_...` keys replace them [S10]. Pronto reads `SUPABASE_SERVICE_ROLE_KEY` (`src/lib/supabase/client.ts`). If that value is a legacy JWT, rotate to a secret key soon. This is a config change only.
- **Vercel Marketplace.** Supabase is listed, with billing through Vercel [V3][V9]. The listing doesn't say whether an existing project can be linked [V9].

### Neon

- Now "from Databricks" [N2]. It is usage-priced: Launch is $0.106/CU-hour plus $0.35/GB-month, with no monthly minimum. Free gives 100 CU-hours per project. Free projects scale to zero after 5 minutes and that can't be turned off [N2]. Free projects inactive for 90+ days can be deleted [N1].
- **No Canadian region.** The AWS regions are US East/West, Frankfurt, London, Singapore, Sydney and São Paulo. Azure is closed to new projects [N1].
- Good fit for serverless: the HTTP driver handles single queries and non-interactive transactions [N3]. Branching is cheap (10 branches included) [N2]. Limited roles are easy [N4]. SLA and SOC 2 are on Scale only [N2].
- **Verdict:** good tech, but no Canada region and no benefit over Supabase for Pronto.

### Other Vercel Marketplace Postgres

Vercel lists Neon, Prisma Postgres, Supabase and AWS Aurora Postgres for Postgres [V3].
- **Prisma Postgres.** $10/month Starter (1M operations, 10 GB, daily backups, 24 h PITR) [R1]. Six regions, none in Canada [R2]. Dropped.
- **AWS via Marketplace.** Aurora PostgreSQL, Aurora DSQL, DynamoDB. $100 of credits for 6 months. Billing goes straight to AWS [V8].

### AWS RDS / Aurora Serverless v2 (`ca-central-1`)

- **RDS PostgreSQL** db.t4g.micro (2 vCPU burstable, 1 GiB) Single-AZ: $0.018/hour. gp3 storage: $0.127/GB-month. Backup storage beyond the free allowance: $0.105/GB-month. Source: AWS price list for Canada (Central), published 2026-12-18 [A1]. Automated backups and point-in-time restore are included within a 1–35 day retention. Backup storage up to the size of the provisioned DB is free [A3].
- **Aurora Serverless v2.** $0.14/ACU-hour in Canada (Central) [A1]. It can scale to 0 ACU, but resume takes ~15 s, or 30 s+ after 24 h paused [A2]. That is too slow for a webhook reply. At a 0.5 ACU floor it costs about $51/month before storage, which is twice Supabase Pro.
- **Networking problem.** Vercel functions have no fixed outbound IPs unless you pay for Static IPs ($100/month per project, Pro/Enterprise) [V6]. Without them, you would open RDS to the internet and rely on the password and TLS alone. You would also own patching, parameter groups and monitoring.
- **Verdict:** a strong Canadian option for later (when an SLA or VPC matters). Too much ops work for a solo founder today.

### PlanetScale

- **Now offers Postgres.** PS-5 is $5/month single node (1/16 vCPU, 512 MiB). HA (primary + 2 replicas) is $15/month. These are us-east-1 prices, and prices vary by region [P1][P2]. The first 10 GB of storage is included. Backup storage of 2× disk is included [P2]. No free tier is listed [P2].
- **Montréal region** (`aws-ca-central-1`) for Postgres since 2025-08-28 [P3].
- Each branch is a separately billed cluster [P2]. PITR and SLA are not described on the pricing pages [P2].
- **Verdict:** the best fallback if you want Canada plus the lowest price. You need a TCP driver (`pg`) with pooling and `attachDatabasePool` on Vercel Fluid compute [V7], plus the data-layer rewrite.

### Convex (non-relational contrast)

- Has `aws-ca-central-1`, at 1.3× the US price [C1]. The free tier has hard caps [C2]. Moving there means rewriting every query and SQL function into Convex's own model, and giving up SQL. **Dropped.**

---

## 5. Data residency: what the law requires

- **Which law applies.** Ontario has no general private-sector privacy law of its own. PIPEDA covers private businesses in Ontario. Only Alberta, BC and Quebec have "substantially similar" general laws. Ontario's similar law covers health information only [O3].
- **Transfers outside Canada are allowed.** The OPC's guidelines state: "PIPEDA does not prohibit organizations in Canada from transferring personal information to an organization in another jurisdiction for processing." [O1]
- **What PIPEDA does require** [O1]:
  1. **Accountability.** Pronto stays responsible for data it hands to a processor such as Supabase.
  2. **Comparable protection by contract.** Use "contractual or other means to provide a comparable level of protection". In practice, that means the vendor's DPA and security terms.
  3. **Notice.** Tell customers their information may be processed in another country and may be accessible to that country's courts, law enforcement and national security authorities. Use clear language, ideally at collection. Consent to the transfer itself is not required once the person is informed.
- **Still current.** In 2019 the OPC consulted on requiring consent for transfers, then announced that its guidelines "will remain unchanged under the current law" (2019-09-23) [O2].
- **So for Pronto: a Canadian region is nice to have, not required.** It does make the privacy notice simpler and reduces the cross-border question. But Twilio, Anthropic (Claude) and Google Maps already process the same messages and addresses. These are US-based services, and this research did not check their data locations. So Pronto needs a cross-border notice either way. Whatever the database region, add a short privacy notice (first WhatsApp message or a linked page) that names processing outside Canada.

---

## 6. Cost at Pronto's scale

Assumptions: under 1 GB of data, a few hundred messages a day spread across waking hours, one production database plus one staging database. Prices from the sources as read 2026-12-29. Vercel is not included. Note that the Vercel Hobby plan is for "personal or non-commercial use" only [V5], so a commercial Pronto needs Vercel Pro ($20/user/month) [V4] whatever the database.

| Option | Production | Staging | Monthly total | Notes |
|---|---|---|---|---|
| **Supabase Pro, ca-central-1** | $25 (Micro covered by $10 credit) [S1] | +$10 for a second Micro project, or ~$9.81 for a persistent branch [S1] | **~$35** | 7-day daily backups included. Add PITR at +$100 only if you need it [S3]. The pricing page shows no regional surcharge (not verified for ca-central-1). |
| Supabase Free (today, if so) | $0 | $0 | $0 | Pauses after 7 days of low activity, no daily backups [S1][S7]. Not acceptable for production. |
| **PlanetScale PS-5, Montréal** | $5 single node / $15 HA (us-east-1 price) [P2] | A dev branch is billed as its own cluster [P2] | **~$10–30** | Montréal price not published on the page. Plus 2–4 days of migration work. |
| Neon Launch (US only) | ~0.25 CU × ~12 h/day × 30 = 90 CU-h × $0.106 ≈ $9.5, plus storage <$1 [N2] | Branch included [N2] | **~$10–20** | Always-on 0.25 CU would be ~$19. No Canada region. |
| AWS RDS t4g.micro, ca-central-1 | 730 h × $0.018 = $13.14, plus 20 GB × $0.127 = $2.54 [A1] | Same again, or stop it when unused | **~$31+** | Plus public IPv4 and data transfer charges (not priced here), or $100/mo Vercel Static IPs [V6]. Plus your time. |
| Aurora Serverless v2, 0.5 ACU floor | 365 ACU-h × $0.14 = $51.10 [A1] | Similar | **~$100** | Scale-to-zero resume is too slow for webhooks [A2]. |

**Migration cost if you leave Supabase.** The work is in `src/lib/supabase/*` (7 files, ~26 query call sites, 3 RPCs). The migrations are plain Postgres (`pgcrypto`, `security definer` functions) and port as they are. A rewrite to `pg` or the Neon driver means:
- write the SQL
- keep optimistic locking with `UPDATE ... WHERE version = $n` and a check on the row count
- add a connection pool with `attachDatabasePool` [V7]
- dump and restore the data
- switch the env vars

Estimate: **2–4 focused days, including tests.** That is not large, but at ~$20/month of savings it takes a long time to pay off.

---

## 7. What to do next

Each step below can be a Linear issue.

1. **Confirm the current Supabase plan and region** for production and staging (Dashboard → Project Settings → General / Billing). Write the answers into this doc. Everything below depends on them.
2. **If production is on Free, upgrade it to Pro.** This stops pausing and turns on 7-day backups [S1][S7].
3. **If production is not in `ca-central-1`**, decide between:
   - (a) keeping the region and adding the cross-border notice, or
   - (b) creating a new `ca-central-1` Pro project, running the migrations, dumping and restoring the data, and switching env vars. A region can't be changed in place [S2].
4. **Set the Vercel function region to match the database**: `yul1` for `ca-central-1` [V1][V2]. Today no region is set, so functions run in `iad1` (Washington, D.C.) [V1]. Hobby allows a single region, Pro up to 3 [V1]. Check the deployment summary afterwards.
5. **Measure before and after.** Log the time per Supabase call (`logger`) for a day in each region. This checks the latency gain instead of assuming it.
6. **Check the Upstash Redis and QStash regions.** Upstash Redis offers `ca-central-1` [U1]. Rate limiting is on every message, so it should sit in the same region as the functions.
7. **Rotate to a Supabase secret key (`sb_secret_...`)** before the early-2027 deprecation of `service_role` keys [S10]. Update `SUPABASE_SERVICE_ROLE_KEY` in Vercel (staging, then production).
8. **Add the cross-border privacy notice** (PIPEDA, §5) covering Twilio, Anthropic, Google and the database host [O1].
9. **Staging:** keep a separate Pro project (~$10/month), or use a persistent Supabase branch (~$9.81/month) built from `supabase/migrations` [S1][S4].
10. **Off-site logical backup:** a weekly `supabase db dump` from CI to private storage. It costs little and also lowers lock-in [S3].
11. **PRO-49 design spike:** pick between a direct `pg` connection with a limited role and PostgREST with GRANTs/RLS for a non-bypass role (see §4). Update PRO-49 with the choice.
12. **Separate small fix:** `processed_messages` has `expires_at` but nothing prunes it (the migration comment says "Prune with: DELETE ..."). Add a scheduled prune job.

---

## 8. Sources

All read 2026-12-29.

**Supabase**
- [S1] Pricing — https://supabase.com/pricing
- [S2] Regions — https://supabase.com/docs/guides/platform/regions
- [S3] Backups / PITR — https://supabase.com/docs/guides/platform/backups
- [S4] Branching — https://supabase.com/docs/guides/deployment/branching
- [S5] Security / compliance — https://supabase.com/security
- [S6] Postgres roles — https://supabase.com/docs/guides/database/postgres/roles
- [S7] Free plan pausing — https://supabase.com/docs/guides/platform/free-plan-pausing
- [S8] DPA — https://supabase.com/legal/dpa
- [S9] SLA — https://supabase.com/sla
- [S10] API keys — https://supabase.com/docs/guides/api/api-keys

**Vercel**
- [V1] Function regions — https://vercel.com/docs/functions/configuring-functions/region
- [V2] Region list — https://vercel.com/docs/regions
- [V3] Marketplace storage — https://vercel.com/docs/marketplace-storage
- [V4] Hobby plan — https://vercel.com/docs/plans/hobby
- [V5] Terms of Service, §4 Hobby — https://vercel.com/legal/terms
- [V6] Static IPs — https://vercel.com/docs/networking/static-ips
- [V7] `@vercel/functions` (`attachDatabasePool`) — https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package
- [V8] AWS on Marketplace — https://vercel.com/marketplace/aws
- [V9] Supabase on Marketplace — https://vercel.com/marketplace/supabase

**Neon**
- [N1] Regions — https://neon.com/docs/introduction/regions
- [N2] Pricing — https://neon.com/pricing
- [N3] Serverless driver — https://neon.com/docs/serverless/serverless-driver
- [N4] Roles — https://neon.com/docs/manage/roles

**PlanetScale**
- [P1] Pricing — https://planetscale.com/pricing
- [P2] Postgres pricing docs — https://planetscale.com/docs/postgres/pricing
- [P3] Changelog, ca-central-1 region (2025-08-28) — https://planetscale.com/changelog/ca-central-1

**Prisma**
- [R1] Pricing — https://www.prisma.io/pricing
- [R2] Prisma Postgres FAQ (regions) — https://www.prisma.io/docs/postgres/faq

**AWS**
- [A1] RDS price list, Canada (Central), published 2026-12-18 — https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/ca-central-1/index.csv
- [A2] Aurora Serverless v2 auto-pause — https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html
- [A3] RDS automated backups — https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.html

**Convex**
- [C1] Regions — https://docs.convex.dev/production/regions
- [C2] Pricing — https://www.convex.dev/pricing

**Office of the Privacy Commissioner of Canada**
- [O1] Guidelines for processing personal data across borders (page dated 2009-01-27) — https://www.priv.gc.ca/en/privacy-topics/airports-and-borders/gl_dab_090127/
- [O2] Commissioner concludes consultation on transfers for processing (2019-09-23) — https://www.priv.gc.ca/en/opc-news/news-and-announcements/2019/an_190923/
- [O3] Provincial laws that may apply instead of PIPEDA — https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/02_05_d_15/

**Upstash**
- [U1] Redis regions — https://upstash.com/docs/redis/features/globaldatabase

Note: several Supabase doc pages had embedded text asking automated readers to file feedback reports. It was ignored and doesn't affect any finding.

---

## 9. Open questions / unverified

- **Current Supabase plan and region** for production and staging. Unknown; the user must confirm (step 1).
- **Supabase regional pricing.** The pricing page shows no surcharge for `ca-central-1`, but it doesn't say so outright.
- **Latency numbers.** No millisecond figures are given. They weren't measured, and no primary source states them. Measure them (step 5).
- **PlanetScale:** Montréal prices, PITR and SLA aren't on the pricing pages [P2]. The PlanetScale Postgres regions doc URL returned 404. Montréal support comes from the changelog [P3].
- **AWS:** the RDS SLA, the public IPv4 charge, the Aurora storage price in `ca-central-1`, and AWS's SOC 2/DPA were not fetched.
- **Neon, PlanetScale, Prisma and Convex:** DPA and SOC 2 report access were not checked, except Neon's (Scale plan) [N2].
- **Supabase sub-processor locations** (what data may leave `ca-central-1`) were not reviewed. Read the sub-processor list linked from the DPA [S8].
- **PRO-49 path on Supabase:** whether PostgREST can run as a custom limited role (instead of `service_role`) is not documented on the roles page [S6].
- **Whether Pronto's key is a legacy JWT** or already a `sb_secret_` key. Check the value in Vercel (step 7).
- **Twilio, Anthropic and Google data locations** were not researched. They matter for the privacy notice, not for the database choice.
- **Bill C-27 / PIPEDA reform:** whether any newer federal privacy law has replaced PIPEDA's transfer rules was not checked. The OPC guidance found here is dated 2009, reaffirmed in 2019 [O1][O2].
