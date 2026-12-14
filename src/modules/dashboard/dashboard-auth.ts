import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, Response } from "express";
import { HttpError } from "../../common/http-error.js";
import type { DatabaseClient } from "../../database/connection.js";
import { verifyOwnerPassword } from "./password-hash.js";

const sessionTtl = 8 * 60 * 60 * 1000;
const loginWindow = 15 * 60 * 1000;
const loginCsrfTtl = 10 * 60 * 1000;
const opaqueToken = /^[a-f0-9]{64}$/;

interface OwnerSession {
  idHash: string;
  csrf: string;
}

export class DashboardAuth {
  private readonly sessionCookie: string;
  private readonly loginCookie: string;
  private readonly cookieOptions: CookieOptions;
  private readonly passwordVersion: string;
  private activeVerifications = 0;

  public constructor(private readonly db: DatabaseClient, private readonly origin: URL, private readonly passwordHash: string) {
    const secure = origin.protocol === "https:";
    const prefix = secure ? "__Host-" : "";
    this.sessionCookie = `${prefix}notify_owner`;
    this.loginCookie = `${prefix}notify_login_csrf`;
    this.cookieOptions = { httpOnly: true, secure, sameSite: "strict", path: "/" };
    this.passwordVersion = hash(passwordHash);
  }

  public checkOrigin(req: Request): void {
    if (req.header("origin") !== this.origin.origin) throw new HttpError(403, "Request origin was rejected.");
  }

  public loginCsrf(req: Request, res: Response): string {
    const existing = readCookie(req, this.loginCookie);
    if (existing) return existing;
    const csrf = randomToken();
    res.cookie(this.loginCookie, csrf, { ...this.cookieOptions, maxAge: loginCsrfTtl });
    return csrf;
  }

  public async login(req: Request, res: Response, password: string, csrf: unknown): Promise<void> {
    checkCsrf(csrf, readCookie(req, this.loginCookie));
    await this.admitLogin(req.ip ?? "unknown");
    if (this.activeVerifications >= 2) throw new HttpError(429, "Too many login attempts. Try again later.");

    this.activeVerifications++;
    try {
      if (!(await verifyOwnerPassword(password, this.passwordHash))) throw new HttpError(401, "Incorrect password.");
    } finally {
      this.activeVerifications--;
    }

    const token = randomToken();
    const previous = readCookie(req, this.sessionCookie);
    const now = Date.now();
    await this.db.batch([
      {
        sql: "DELETE FROM dashboard_sessions WHERE expires_at <= ? OR password_version <> ? OR id_hash = ?",
        args: [now, this.passwordVersion, previous ? hash(previous) : ""]
      },
      {
        sql: "INSERT INTO dashboard_sessions (id_hash, csrf_token, password_version, expires_at) VALUES (?, ?, ?, ?)",
        args: [hash(token), randomToken(), this.passwordVersion, now + sessionTtl]
      }
    ], "write");
    res.clearCookie(this.loginCookie, this.cookieOptions);
    res.cookie(this.sessionCookie, token, { ...this.cookieOptions, maxAge: sessionTtl });
  }

  public async session(req: Request): Promise<OwnerSession | null> {
    const token = readCookie(req, this.sessionCookie);
    if (!token) return null;
    const idHash = hash(token);
    const { rows } = await this.db.execute({
      sql: "SELECT csrf_token FROM dashboard_sessions WHERE id_hash = ? AND password_version = ? AND expires_at > ?",
      args: [idHash, this.passwordVersion, Date.now()]
    });
    return rows[0] ? { idHash, csrf: String(rows[0].csrf_token) } : null;
  }

  public async requireWriteSession(req: Request): Promise<OwnerSession> {
    const session = await this.session(req);
    if (!session) throw new HttpError(401, "Sign in to manage notifications.");
    checkCsrf(req.body?.csrf, session.csrf);
    return session;
  }

  public async logout(res: Response, session: OwnerSession): Promise<void> {
    await this.db.execute({ sql: "DELETE FROM dashboard_sessions WHERE id_hash = ?", args: [session.idHash] });
    res.clearCookie(this.sessionCookie, this.cookieOptions);
  }

  private async admitLogin(ip: string): Promise<void> {
    const windowStart = Math.floor(Date.now() / loginWindow) * loginWindow;
    const transaction = await this.db.transaction("write");
    let allowed = true;
    try {
      for (const [subject, limit] of [[hash(ip), 5], ["all", 20]] as const) {
        const { rows } = await transaction.execute({
          sql: `INSERT INTO dashboard_login_attempts (subject, window_start, attempts) VALUES (?, ?, 1)
                ON CONFLICT (subject, window_start) DO UPDATE SET attempts = attempts + 1 RETURNING attempts`,
          args: [subject, windowStart]
        });
        if (Number(rows[0]?.attempts) > limit) {
          allowed = false;
          break;
        }
      }
      await transaction.execute({ sql: "DELETE FROM dashboard_login_attempts WHERE window_start < ?", args: [windowStart] });
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
    if (!allowed) throw new HttpError(429, "Too many login attempts. Try again in a few minutes.");
  }
}

function checkCsrf(value: unknown, expected: string | undefined): void {
  if (typeof value !== "string" || !opaqueToken.test(value) || !expected ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(expected))) {
    throw new HttpError(403, "This form expired or could not be verified. Reload the page and try again.");
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const prefix = `${name}=`;
  const matches = req.headers.cookie?.split(";").map((entry) => entry.trim()).filter((entry) => entry.startsWith(prefix));
  const value = matches?.length === 1 ? matches[0]?.slice(prefix.length) : undefined;
  return value && opaqueToken.test(value) ? value : undefined;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomToken(): string {
  return randomBytes(32).toString("hex");
}
