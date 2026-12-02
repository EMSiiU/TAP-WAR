import { useEffect, useRef, useState } from 'react'
import type { User } from '@supabase/supabase-js'
import { supabase, validUsername, type Profile } from './supabase'
import { AccountSaveError, prepareAvatar, saveAccountProfile, type ProfileGateway } from './account'
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  detectAuthProviders,
  formatAuthProviderLabel,
  signOutOtherDevices,
  updateAccountPassword,
  type SecurityGateway,
} from './accountSecurity'
import ProfileAvatar from './ProfileAvatar'

export default function ProfileEditor({
  profile,
  sessionUser,
  onboarding,
  onSaved,
  onCancel,
  onReload,
  onSignOut,
}: {
  profile: Profile
  sessionUser?: User | null
  onboarding: boolean
  onSaved: (profile: Profile, cleanupPending: boolean) => void
  onCancel: () => void
  onReload: () => void
  onSignOut: () => void
}) {
  const [section, setSection] = useState<'profile' | 'security'>('profile')
  const [username, setUsername] = useState(profile.username ?? '')
  const [photo, setPhoto] = useState<Blob | null | undefined>(undefined)
  const [preview, setPreview] = useState<string | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState('')
  const [needsReload, setNeedsReload] = useState(false)

  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [securityBusy, setSecurityBusy] = useState(false)
  const [securityError, setSecurityError] = useState('')
  const [securityNotice, setSecurityNotice] = useState('')

  const objectUrl = useRef<string | null>(null)
  const alive = useRef(true)
  const photoInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
    }
  }, [])

  async function selectPhoto(file?: File) {
    if (!file) return
    setProcessing(true); setError('')
    try {
      const prepared = await prepareAvatar(file)
      if (!alive.current) return
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
      objectUrl.current = URL.createObjectURL(prepared)
      setPreview(objectUrl.current); setPhoto(prepared)
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : 'No se pudo leer la imagen.')
    } finally {
      if (alive.current) setProcessing(false)
      if (photoInput.current) photoInput.current.value = ''
    }
  }

  function removePhoto() {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
    objectUrl.current = null
    setPhoto(profile.avatar_path ? null : undefined)
    setPreview(profile.avatar_path ? null : undefined)
    setError('')
  }

  async function save(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!supabase || busy || processing || needsReload) return
    setBusy(true); setError('')
    const client = supabase
    const gateway: ProfileGateway = {
      upload: async (path, blob) => {
        const { error: failure } = await client.storage.from('avatars').upload(path, blob,
          { contentType: 'image/webp', cacheControl: '3600', upsert: false })
        return { error: failure }
      },
      update: async (id, updatedAt, fields) => {
        const { data, error: failure } = await client.from('profiles').update(fields)
          .eq('id', id).eq('updated_at', updatedAt).select('*').maybeSingle()
        return { data: data as Profile | null, error: failure }
      },
      remove: async path => {
        const { error: failure } = await client.storage.from('avatars').remove([path])
        return { error: failure }
      },
    }
    try {
      const result = await saveAccountProfile(gateway, profile, username, photo)
      if (alive.current) onSaved(result.profile, result.cleanupPending)
    } catch (failure) {
      if (!alive.current) return
      setError(failure instanceof Error ? failure.message : 'No se pudo guardar el perfil.')
      setNeedsReload(failure instanceof AccountSaveError ? failure.reloadProfile : true)
    } finally { if (alive.current) setBusy(false) }
  }

  const providerSummary = detectAuthProviders(sessionUser)

  function createSecurityGateway(): SecurityGateway {
    const client = supabase
    if (!client) {
      throw new Error('Supabase no está configurado.')
    }
    return {
      updatePassword: (password) => client.auth.updateUser({ password }),
      signOutOthers: () => client.auth.signOut({ scope: 'others' }),
    }
  }

  async function savePassword(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (securityBusy) return
    setSecurityBusy(true)
    setSecurityError('')
    setSecurityNotice('')
    try {
      await updateAccountPassword(createSecurityGateway(), newPassword, confirmPassword)
      if (!alive.current) return
      setNewPassword('')
      setConfirmPassword('')
      setSecurityNotice(
        providerSummary.isOAuthOnly
          ? 'Contraseña establecida. Ya puedes iniciar sesión también con tu correo y contraseña.'
          : 'Contraseña actualizada correctamente.',
      )
    } catch (failure) {
      if (alive.current) {
        setSecurityError(
          failure instanceof Error ? failure.message : 'No se pudo actualizar la contraseña.',
        )
      }
    } finally {
      if (alive.current) setSecurityBusy(false)
    }
  }

  async function handleSignOutOtherDevices() {
    if (securityBusy) return
    setSecurityBusy(true)
    setSecurityError('')
    setSecurityNotice('')
    try {
      await signOutOtherDevices(createSecurityGateway())
      if (alive.current) {
        setSecurityNotice(
          'Se cerraron todas las sesiones abiertas en otros dispositivos. Tu sesión actual sigue activa.',
        )
      }
    } catch (failure) {
      if (alive.current) {
        setSecurityError(
          failure instanceof Error ? failure.message : 'No se pudieron cerrar las otras sesiones.',
        )
      }
    } finally {
      if (alive.current) setSecurityBusy(false)
    }
  }

  return <main className="lobby-page auth-page">
    <section className="lobby-card profile-card" aria-labelledby="profile-title">
      <p className="auth-eyebrow">TAP-WAR · TU CUENTA</p>
      <h1 id="profile-title" className="lobby-title">
        {onboarding ? 'Elige tu identidad' : section === 'security' ? 'Seguridad de cuenta' : 'Mi perfil'}
      </h1>
      <p className="lobby-subtitle">
        {onboarding
          ? 'Un nombre propio antes de tu primera partida.'
          : section === 'security'
            ? 'Gestiona tu contraseña y las sesiones activas en otros dispositivos.'
            : 'Tu nombre y tu foto, a tu manera.'}
      </p>

      {!onboarding && (
        <div className="auth-tabs" role="tablist" aria-label="Opciones de cuenta">
          <button
            type="button"
            role="tab"
            aria-selected={section === 'profile'}
            aria-pressed={section === 'profile'}
            disabled={busy || processing || securityBusy}
            onClick={() => {
              setSection('profile')
              setSecurityError('')
              setSecurityNotice('')
            }}
          >
            Perfil
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'security'}
            aria-pressed={section === 'security'}
            disabled={busy || processing || securityBusy}
            onClick={() => {
              setSection('security')
              setError('')
            }}
          >
            Seguridad
          </button>
        </div>
      )}

      {(onboarding || section === 'profile') && (
        <>
          {error && <p className="lobby-alert" role="alert">{error}</p>}
          {needsReload && <button type="button" className="auth-text-button" onClick={onReload}>Actualizar perfil</button>}
          <form onSubmit={event => { void save(event) }}>
            <fieldset className="auth-fields" disabled={busy || processing || needsReload}>
              <ProfileAvatar profile={profile} preview={preview} />
              <div className="profile-photo-actions">
                <label htmlFor="profile-photo" className="auth-file-label">{processing ? 'Preparando imagen…' : 'Elegir foto'}</label>
                <input ref={photoInput} id="profile-photo" type="file" accept="image/jpeg,image/png,image/webp"
                  aria-describedby="photo-help" onChange={event => { void selectPhoto(event.target.files?.[0]) }} />
                {(profile.avatar_path || photo instanceof Blob) && preview !== null &&
                  <button type="button" className="auth-text-button" onClick={removePhoto}>Quitar foto</button>}
              </div>
              <p id="photo-help" className="auth-hint">Opcional. JPG, PNG o WebP, máximo 2 MB. Se recorta al centro en formato cuadrado.</p>
              <div className="lobby-field">
                <label htmlFor="profile-username">Username</label>
                <input id="profile-username" autoComplete="nickname" value={username}
                  onChange={event => setUsername(event.target.value)} minLength={3} maxLength={20}
                  pattern="[A-Za-z0-9_]{3,20}" aria-describedby="profile-username-help" required />
              </div>
              <p id="profile-username-help" className="auth-hint">De 3 a 20 letras sin acentos, números o guion bajo. Será tu nombre en la arena y puedes cambiarlo después.</p>
              <button type="submit" className="lobby-submit" disabled={!validUsername(username)}>
                {busy ? 'Guardando…' : onboarding ? 'Continuar al lobby' : 'Guardar y volver'}
              </button>
            </fieldset>
          </form>
        </>
      )}

      {!onboarding && section === 'security' && (
        <div className="security-stack">
          <div className="security-box">
            <p className="security-box-title">Métodos de acceso vinculados</p>
            <p className="auth-hint">
              Correo: <strong>{sessionUser?.email ?? 'No disponible'}</strong>
            </p>
            <div className="security-providers">
              {providerSummary.providers.length > 0 ? (
                providerSummary.providers.map((provider) => (
                  <span key={provider} className="security-provider-pill">
                    {formatAuthProviderLabel(provider)}
                  </span>
                ))
              ) : (
                <span className="security-provider-pill">Sesión autenticada</span>
              )}
            </div>
            {providerSummary.isOAuthOnly && (
              <p className="auth-hint">
                Tu cuenta se creó con proveedor externo. Establece una contraseña si también deseas acceder con correo y contraseña.
              </p>
            )}
          </div>

          {securityError && <p className="lobby-alert" role="alert">{securityError}</p>}
          {securityNotice && <p className="auth-notice" role="status">{securityNotice}</p>}

          <form className="security-box" onSubmit={event => { void savePassword(event) }}>
            <fieldset className="auth-fields" disabled={securityBusy}>
              <p className="security-box-title">
                {providerSummary.isOAuthOnly ? 'Establecer contraseña' : 'Cambiar contraseña'}
              </p>
              <div className="lobby-field">
                <label htmlFor="security-new-password">Nueva contraseña</label>
                <input
                  id="security-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={event => setNewPassword(event.target.value)}
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={MAX_PASSWORD_LENGTH}
                  required
                />
              </div>
              <div className="lobby-field">
                <label htmlFor="security-confirm-password">Confirmar nueva contraseña</label>
                <input
                  id="security-confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={event => setConfirmPassword(event.target.value)}
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={MAX_PASSWORD_LENGTH}
                  required
                />
              </div>
              <button type="submit" className="lobby-submit" disabled={securityBusy || !newPassword || !confirmPassword}>
                {securityBusy
                  ? 'Actualizando…'
                  : providerSummary.isOAuthOnly
                    ? 'Establecer contraseña'
                    : 'Guardar nueva contraseña'}
              </button>
            </fieldset>
          </form>

          <div className="security-box">
            <p className="security-box-title">Sesiones activas</p>
            <p className="auth-hint">
              Cierra la sesión en cualquier otro navegador o dispositivo donde hayas iniciado sesión sin desconectar este equipo.
            </p>
            <button
              type="button"
              className="auth-secondary-btn"
              disabled={securityBusy}
              onClick={() => { void handleSignOutOtherDevices() }}
            >
              {securityBusy ? 'Procesando…' : 'Cerrar sesión en otros dispositivos'}
            </button>
          </div>
        </div>
      )}

      <div className="profile-actions">
        {!onboarding && <button type="button" disabled={busy || processing || securityBusy} onClick={onCancel}>Volver al lobby</button>}
        <button type="button" disabled={securityBusy} onClick={onSignOut}>Cerrar sesión</button>
      </div>
    </section>
  </main>
}
