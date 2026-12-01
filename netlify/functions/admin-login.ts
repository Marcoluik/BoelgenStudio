/**
 * POST /api/admin/login  { password }  ->  { token, expiresAt }
 *
 * Bytter admin-kodeordet til et token, der gælder i 12 timer.
 *
 * Spærring: hvert forsøg registreres, før kodeordet tjekkes. Efter for mange forkerte
 * forsøg inden for et kvarter afvises alle forsøg (også med rigtigt kodeord), til
 * kvarteret er gået. Der er én grænse pr. IP-adresse og én samlet, så gæt fordelt på
 * mange adresser også bliver stoppet.
 */
import { adminConfigured, checkPassword, issueToken } from "../lib/admin-auth";
import { db, json } from "../lib/clients";

export const config = { path: "/api/admin/login" };

const WRONG_PASSWORD_DELAY_MS = 500;
const WINDOW_MINUTES = 15;
const MAX_FAILURES_PER_IP = 5;
const MAX_FAILURES_TOTAL = 30;
/** Vilkårligt, fast tal: låsen der sikrer, at samtidige forsøg tælles ét ad gangen */
const LOGIN_LOCK_ID = 7341001;

function clientIp(req: Request, context?: { ip?: string }): string {
  const ip = context?.ip ?? req.headers.get("x-nf-client-connection-ip") ?? "";
  return ip.slice(0, 64) || "ukendt";
}

function tooManyAttempts(): Response {
  const response = json({ error: "too_many_attempts", retryAfterMinutes: WINDOW_MINUTES }, 429);
  response.headers.set("retry-after", String(WINDOW_MINUTES * 60));
  return response;
}

export default async (req: Request, context?: { ip?: string }): Promise<Response> => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!adminConfigured()) return json({ error: "admin_not_configured" }, 503);

  const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
  const ip = clientIp(req, context);
  const sql = db();

  let attemptId: string;
  let failuresFromIp: number;
  let failuresTotal: number;
  try {
    // Én transaktion med lås: samtidige gæt kan ikke alle nå at se "0 tidligere forsøg".
    // Forsøget gemmes som forkert og rettes kun til rigtigt, hvis kodeordet passer.
    const [, inserted, counts] = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(${LOGIN_LOCK_ID}::bigint)`,
      sql`INSERT INTO admin_login_attempts (ip) VALUES (${ip}) RETURNING id`,
      sql`
        SELECT
          count(*) FILTER (WHERE ip = ${ip})::int AS from_ip,
          count(*)::int AS total
        FROM admin_login_attempts
        WHERE NOT success AND attempted_at > now() - make_interval(mins => ${WINDOW_MINUTES}::int)
      `,
    ]);
    attemptId = String(inserted[0].id);
    // Tallene inkluderer det aktuelle forsøg
    failuresFromIp = Number(counts[0].from_ip);
    failuresTotal = Number(counts[0].total);
  } catch (err) {
    // Kan forsøget ikke registreres, lukkes der helt af frem for at tillade ubegrænsede gæt
    console.error("[admin-login] kunne ikke registrere forsøg:", (err as Error).message);
    return json({ error: "server_error" }, 500);
  }

  if (failuresFromIp > MAX_FAILURES_PER_IP || failuresTotal > MAX_FAILURES_TOTAL) {
    return tooManyAttempts();
  }

  if (!checkPassword(body?.password)) {
    // Gør det langsomt at gætte kodeord
    await new Promise((resolve) => setTimeout(resolve, WRONG_PASSWORD_DELAY_MS));
    return json({ error: "wrong_password" }, 401);
  }

  // Rigtigt kodeord: nulstil tælleren for denne adresse, og ryd gamle rækker væk
  await sql.transaction([
    sql`UPDATE admin_login_attempts SET success = true WHERE id = ${attemptId}`,
    sql`DELETE FROM admin_login_attempts WHERE ip = ${ip} AND NOT success`,
    sql`DELETE FROM admin_login_attempts WHERE attempted_at < now() - interval '7 days'`,
  ]).catch((err) => console.error("[admin-login] oprydning fejlede:", (err as Error).message));

  return json(issueToken());
};
