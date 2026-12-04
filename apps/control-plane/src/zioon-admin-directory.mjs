import { readFile } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value) => createHash("sha256").update(value).digest();
const invalid = () => Object.assign(new Error("Invalid directory query"), { statusCode: 400 });
const literal = (value) => value.replace(/[\\%_]/g, "\\$&");
export const DIRECTORY_PATH = "/api/v1/zioon/admin/account-directory";

export function directoryQuery(input = {}) {
  const integer = (key, fallback, max) => {
    const value = input[key] ?? fallback;
    if (
      !/^[1-9]\d*$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) > max
    )
      throw invalid();
    return Number(value);
  };
  const page = integer("page", 1, 100000),
    pageSize = integer("pageSize", 25, 100);
  const q = input.q ?? "",
    sort = input.sort ?? "createdAt",
    order = input.order ?? "desc";
  if (
    typeof q !== "string" ||
    q.length > 200 ||
    /[\x00-\x1f]/.test(q) ||
    !["createdAt", "name", "email"].includes(sort) ||
    !["asc", "desc"].includes(order)
  )
    throw invalid();
  const source = input.source ?? "",
    verified = input.verified ?? "";
  const date = (key) => {
    if (input[key] === undefined || input[key] === "") return null;
    const value = Number(input[key]);
    if (
      !/^\d{1,16}$/.test(String(input[key])) ||
      !Number.isSafeInteger(value) ||
      value > 8640000000000000
    )
      throw invalid();
    return value;
  };
  const from = date("from"),
    to = date("to");
  if (
    !["", "unknown", "direct", "memory", "workbench", "adc"].includes(source) ||
    !["", "true", "false"].includes(verified) ||
    (from !== null && to !== null && from >= to)
  )
    throw invalid();
  return { page, pageSize, q: q.trim(), sort, order, source, verified, from, to };
}

/** Only registration metadata and owned-device counts; never creates product accounts. */
export class ZioonAdminDirectory {
  constructor({ pool, issuer, now = Date.now }) {
    Object.assign(this, { pool, issuer: issuer.replace(/\/+$/, ""), now });
  }
  async list(input) {
    const query = directoryQuery(input);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const filter = `($1='' OR u.name ILIKE $1 ESCAPE '\\' OR u.email ILIKE $1 ESCAPE '\\'
        OR u.id ILIKE $1 ESCAPE '\\')
        AND ($2='' OR COALESCE(u."registrationSource",'unknown')=$2)
        AND ($3='' OR u."emailVerified"=($3='true'))
        AND ($4::timestamp IS NULL OR u."createdAt">=$4)
        AND ($5::timestamp IS NULL OR u."createdAt"<$5)`;
      const search = query.q ? `%${literal(query.q)}%` : "";
      const values = [
        search,
        query.source,
        query.verified,
        query.from === null ? null : new Date(query.from),
        query.to === null ? null : new Date(query.to)
      ];
      const total = (
        await client.query(
          `SELECT COUNT(*)::int AS total FROM adc_auth_users u
        WHERE ${filter}`,
          values
        )
      ).rows[0].total;
      const column = { createdAt: 'u."createdAt"', name: "u.name", email: "u.email" }[query.sort];
      const result = await client.query(
        `SELECT u.id,u.name,u.email,u."emailVerified",
        u."createdAt",u."updatedAt",u."registrationSource",
        (SELECT COUNT(*)::int FROM adc_nodes n JOIN adc_accounts a ON a.account_id=n.account_id
          WHERE a.user_id=u.id AND n.status='active') AS device_count
        FROM adc_auth_users u WHERE ${filter}
        ORDER BY ${column} ${query.order},u.id ${query.order} LIMIT $6 OFFSET $7`,
        [...values, query.pageSize, (query.page - 1) * query.pageSize]
      );
      await client.query("COMMIT");
      return {
        issuer: this.issuer,
        generatedAt: this.now(),
        total,
        page: query.page,
        pageSize: query.pageSize,
        data: result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          emailVerified: row.emailVerified === true,
          registrationSource: ["direct", "memory", "workbench", "adc"].includes(
            row.registrationSource
          )
            ? row.registrationSource
            : "unknown",
          createdAt: new Date(row.createdAt).getTime(),
          updatedAt: new Date(row.updatedAt).getTime(),
          adc: { ownedDeviceCount: row.device_count }
        }))
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

export async function registerZioonAdminDirectory(app, { pool, issuer, tokenFile }) {
  // Optional during rolling upgrades; an absent configuration never exposes a directory.
  if (!tokenFile) return;
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{43,256}$/.test(token))
    throw new Error("Directory token must be at least 32 random bytes encoded as base64url");
  const expected = digest(token);
  const directory = new ZioonAdminDirectory({ pool, issuer });
  app.get(DIRECTORY_PATH, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const authorization = request.headers.authorization;
    if (
      typeof authorization !== "string" ||
      authorization.length > 512 ||
      !authorization.startsWith("Bearer ") ||
      !timingSafeEqual(expected, digest(authorization.slice(7)))
    ) {
      return reply.code(401).send({ code: "directory_authentication_required" });
    }
    try {
      return await directory.list(request.query);
    } catch (error) {
      return reply.code(error.statusCode === 400 ? 400 : 503).send({
        code: error.statusCode === 400 ? "invalid_directory_query" : "directory_unavailable"
      });
    }
  });
}
