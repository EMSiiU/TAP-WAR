import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectAuthProviders,
  formatPasswordError,
  signOutOtherDevices,
  updateAccountPassword,
  validateNewPassword,
} from '../src/auth/accountSecurity.ts'

test('validateNewPassword valida longitud, coincidencia y caracteres prohibidos', () => {
  assert.match(validateNewPassword('1234567', '1234567') ?? '', /8 caracteres/)
  assert.match(validateNewPassword('abcd1234', 'abcd9999') ?? '', /no coinciden/)
  assert.match(validateNewPassword('abcd1234\n', 'abcd1234\n') ?? '', /no permitidos/)
  assert.equal(validateNewPassword('claveSegura123', 'claveSegura123'), null)
})

test('detectAuthProviders distingue cuenta solo Google OAuth de cuenta con correo y contraseña', () => {
  const googleOnly = detectAuthProviders({
    app_metadata: { provider: 'google', providers: ['google'] },
    identities: [{ provider: 'google' }],
  })
  assert.equal(googleOnly.isOAuthOnly, true)
  assert.equal(googleOnly.hasPasswordProvider, false)
  assert.deepEqual(googleOnly.providers, ['google'])

  const hybrid = detectAuthProviders({
    app_metadata: { provider: 'google', providers: ['google', 'email'] },
    identities: [{ provider: 'google' }, { provider: 'email' }],
  })
  assert.equal(hybrid.isOAuthOnly, false)
  assert.equal(hybrid.hasPasswordProvider, true)
})

test('updateAccountPassword y signOutOtherDevices llaman al gateway y traducen errores', async () => {
  let updatedWith = ''
  let signedOutOthers = false

  const okGateway = {
    updatePassword: async (pwd: string) => {
      updatedWith = pwd
      return { error: null }
    },
    signOutOthers: async () => {
      signedOutOthers = true
      return { error: null }
    },
  }

  await updateAccountPassword(okGateway, 'NuevaClave99', 'NuevaClave99')
  assert.equal(updatedWith, 'NuevaClave99')

  await signOutOtherDevices(okGateway)
  assert.equal(signedOutOthers, true)

  assert.match(formatPasswordError({ code: 'same_password' }), /distinta/)
  assert.match(formatPasswordError({ code: 'reauthentication_needed' }), /vuelve a iniciar sesión/)

  await assert.rejects(
    updateAccountPassword(
      {
        updatePassword: async () => ({ error: { code: 'same_password' } }),
        signOutOthers: async () => ({ error: null }),
      },
      'OtraClave123',
      'OtraClave123',
    ),
    /distinta/,
  )
})
