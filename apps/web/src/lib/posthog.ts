import posthogJs from "posthog-js"

const key = import.meta.env.VITE_POSTHOG_KEY
const host = import.meta.env.VITE_POSTHOG_HOST

export const posthog =
  key && host
    ? posthogJs.init(key, {
        api_host: host,
        capture_exceptions: {
          capture_unhandled_errors: true,
          capture_unhandled_rejections: true,
          capture_console_errors: false,
        },
        logs: {
          serviceName: "zendrive-web",
          environment: import.meta.env.MODE,
        },
      })
    : undefined

if (import.meta.env.DEV && !key) {
  console.error(
    new Error(
      "VITE_POSTHOG_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once VITE_POSTHOG_KEY is configured"
    )
  )
}

if (import.meta.env.DEV && !host) {
  console.error(
    new Error(
      "VITE_POSTHOG_HOST variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once VITE_POSTHOG_HOST is configured"
    )
  )
}
