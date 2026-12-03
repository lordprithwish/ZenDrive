import session from "express-session"
import RedisStore from "connect-redis"
import { redis } from "../db/redis.js"
import { env } from "../env.js"

const isProd = env.NODE_ENV === "production"

export const sessionMiddleware = session({
  store: new RedisStore({ client: redis, prefix: "dd:sess:" }),
  secret: env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: "dd.sid",
  cookie: {
    httpOnly: true,
    // Lax everywhere. The web app, gallery and API are different subdomains
    // of one registrable domain — the same *site* — so Lax still rides along
    // on their credentialed fetches, while a page on any other site can no
    // longer make the browser send it (CSRF on form-postable routes).
    sameSite: "lax",
    secure: isProd,
    domain: env.COOKIE_DOMAIN,
    maxAge: 1000 * 60 * 60 * 24 * 30,
  },
})
