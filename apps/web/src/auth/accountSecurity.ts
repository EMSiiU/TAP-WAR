export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 128

export type AuthProviderSummary = {
  providers: string[]
  hasPasswordProvider: boolean
  isOAuthOnly: boolean
}

export type SecurityGateway = {
  updatePassword: (password: string) => Promise<{ error: { message?: string; code?: string } | null }>
  signOutOthers: () => Promise<{ error: { message?: string; code?: string } | null }>
}

export function validateNewPassword(password: string, confirmation: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `La contraseña no puede superar los ${MAX_PASSWORD_LENGTH} caracteres.`
  }
  if (/[\r\n\0]/.test(password)) {
    return 'La contraseña contiene caracteres no permitidos.'
  }
  if (password !== confirmation) {
    return 'Las contraseñas no coinciden.'
  }
  return null
}

const PROVIDER_LABELS: Record<string, string> = {
  email: 'Correo y contraseña',
  google: 'Google',
  github: 'GitHub',
}

export function formatAuthProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider.toLowerCase()] ?? provider
}

export function detectAuthProviders(
  user?: {
    app_metadata?: { provider?: unknown; providers?: unknown } | null
    identities?: { provider?: unknown }[] | null
  } | null,
): AuthProviderSummary {
  const seen = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      seen.add(value.trim().toLowerCase())
    }
  }

  if (Array.isArray(user?.identities)) {
    for (const identity of user.identities) add(identity?.provider)
  }
  if (Array.isArray(user?.app_metadata?.providers)) {
    for (const provider of user.app_metadata.providers) add(provider)
  }
  add(user?.app_metadata?.provider)

  const providers = [...seen]
  const hasPasswordProvider = seen.has('email')
  const isOAuthOnly = providers.length > 0 && !hasPasswordProvider

  return {
    providers,
    hasPasswordProvider,
    isOAuthOnly,
  }
}

export function formatPasswordError(error: { message?: string; code?: string } | null | undefined): string {
  const code = (error?.code ?? '').toLowerCase()
  const message = (error?.message ?? '').toLowerCase()
  if (code === 'same_password' || message.includes('different from the old password')) {
    return 'Elige una contraseña distinta a la actual.'
  }
  if (code === 'weak_password' || message.includes('weak')) {
    return 'Usa una contraseña más segura (mínimo 8 caracteres).'
  }
  if (code === 'reauthentication_needed' || message.includes('reauthentication')) {
    return 'Por seguridad, vuelve a iniciar sesión recientemente antes de cambiar la contraseña.'
  }
  if (message.includes('network') || message.includes('fetch')) {
    return 'No se pudo conectar con autenticación. Revisa tu red e inténtalo de nuevo.'
  }
  return 'No se pudo actualizar la contraseña. Inténtalo de nuevo.'
}

export async function updateAccountPassword(
  gateway: SecurityGateway,
  password: string,
  confirmation: string,
): Promise<void> {
  const validationError = validateNewPassword(password, confirmation)
  if (validationError) {
    throw new Error(validationError)
  }
  const { error } = await gateway.updatePassword(password)
  if (error) {
    throw new Error(formatPasswordError(error))
  }
}

export async function signOutOtherDevices(gateway: SecurityGateway): Promise<void> {
  const { error } = await gateway.signOutOthers()
  if (error) {
    throw new Error('No se pudieron cerrar las sesiones en otros dispositivos. Inténtalo de nuevo.')
  }
}
