import { create } from "zustand"
import { apiGet, apiJson, type HttpError } from "@/lib/api"
import { desktop } from "@/lib/desktop"
import { posthog } from "@/lib/posthog"
import type { User } from "@/lib/types"

type AuthState = {
  user: User | null
  loading: boolean
  error: string | null
  hasFetched: boolean
  fetchMe: () => Promise<void>
  logout: () => Promise<void>
}

export const useAuth = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  error: null,
  hasFetched: false,
  fetchMe: async () => {
    if (get().hasFetched) return
    set({ loading: true, error: null })
    try {
      const u = await apiGet<User>("/api/auth/me")
      posthog?.identify(u.id, {
        email: u.email,
        name: u.name,
        role: u.role,
      })
      set({ user: u, loading: false, hasFetched: true })
    } catch (err) {
      const e = err as HttpError
      set({
        user: null,
        loading: false,
        hasFetched: true,
        error: e.status === 401 ? null : e.message,
      })
    }
  },
  logout: async () => {
    // The desktop app signs in with this computer's device token, not a
    // cookie: it drops that itself, then reloads this page signed out.
    if (desktop) {
      posthog?.reset()
      return desktop.signOut()
    }
    await apiJson<{ ok: boolean }>("/api/auth/logout", "POST")
    posthog?.reset()
    set({ user: null })
  },
}))
