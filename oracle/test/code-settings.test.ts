import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';

describe('code settings', () => {
  const twilioEnv = {
    DRY_RUN: '1',
    LINK_CODES: 'twilio-verify',
    TWILIO_VERIFY_SERVICE_SID: `VA${'0'.repeat(32)}`,
  };

  it('keeps codes in memory and with the operator unless told otherwise', () => {
    const cfg = loadConfig({ DRY_RUN: '1' });
    assert.equal(cfg.codeStoreUrl, null);
    assert.deepEqual(cfg.linkCodes, { via: 'operator' });
  });

  it('takes a Redis URL for the store, and nothing else', () => {
    assert.equal(
      loadConfig({ DRY_RUN: '1', CODE_STORE_URL: 'rediss://default:pw@eu1.example:6379' }).codeStoreUrl,
      'rediss://default:pw@eu1.example:6379',
    );
    assert.throws(
      () => loadConfig({ DRY_RUN: '1', CODE_STORE_URL: 'https://eu1.example' }),
      /CODE_STORE_URL must be a redis/,
    );
  });

  it('reads Twilio credentials as an API key or as the account SID and auth token', () => {
    const viaKey = loadConfig({ ...twilioEnv, TWILIO_API_KEY_SID: `SK${'1'.repeat(32)}`, TWILIO_API_KEY_SECRET: 's3' });
    assert.deepEqual(viaKey.linkCodes, {
      via: 'twilio-verify',
      serviceSid: twilioEnv.TWILIO_VERIFY_SERVICE_SID,
      username: `SK${'1'.repeat(32)}`,
      password: 's3',
    });
    const viaAccount = loadConfig({
      ...twilioEnv,
      TWILIO_ACCOUNT_SID: `AC${'2'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: 'tok',
    });
    assert.equal(viaAccount.linkCodes.via === 'twilio-verify' && viaAccount.linkCodes.username, `AC${'2'.repeat(32)}`);
  });

  it('says what is missing or wrong', () => {
    assert.throws(
      () => loadConfig({ DRY_RUN: '1', LINK_CODES: 'sms' }),
      /LINK_CODES must be operator or twilio-verify/,
    );
    assert.throws(() => loadConfig({ ...twilioEnv, TWILIO_VERIFY_SERVICE_SID: 'VA123' }), /TWILIO_VERIFY_SERVICE_SID/);
    assert.throws(() => loadConfig(twilioEnv), /needs TWILIO_ACCOUNT_SID .* and TWILIO_AUTH_TOKEN/);
    assert.throws(
      () => loadConfig({ ...twilioEnv, TWILIO_API_KEY_SID: `SK${'1'.repeat(32)}` }),
      /needs TWILIO_API_KEY_SECRET/,
    );
  });
});
