import { describe, expect, it } from 'vitest';

import { mask, productionConfig, scanText } from '../src/security/rules.js';

const ids = (path: string, text: string) => scanText(path, text).map((hit) => `${hit.rule.id}@${hit.line}:${hit.severity}`);

describe('security rules', () => {
  it('finds committed credentials and never repeats their value', () => {
    const fake = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    const hits = scanText('src/main/resources/config/application-prod.yml', `aws:\n  access-key-id: ${fake}\n`);
    expect(hits.map((hit) => hit.rule.id)).toEqual(['secret-cloud-key']);
    for (const hit of hits) expect(hit.excerpt).not.toContain(fake);
    expect(hits[0]!.excerpt).toContain(mask(fake));
  });

  it('never lets key material into an excerpt, even on a one-line JSON service account', () => {
    const body = 'MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC7' + 'x'.repeat(60);
    const [hit] = scanText('src/main/resources/service-account.json', `  "private_key": "-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n",`);
    expect(hit!.rule.id).toBe('secret-private-key');
    expect(hit!.excerpt).not.toContain('MIIEvAIBADANBgkqhkiG9w0');
    expect(hit!.excerpt).toContain('-----BEGIN PRIVATE KEY-----');
  });

  it('reads a JWT secret in a production profile as high, in a dev profile as medium, and a placeholder as nothing', () => {
    const secret = 'NWMyYjI0OGQ4ZjM5NGQ0YmI0YzBmZmQxYjI5ZDk3ZTE2ZWMzYTY1Mw==';
    expect(ids('src/main/resources/config/application-prod.yml', `jwt:\n  base64-secret: ${secret}\n`)).toEqual(['secret-jwt@2:high']);
    expect(ids('src/main/resources/config/application-dev.yml', `jwt:\n  base64-secret: ${secret}\n`)).toEqual(['secret-jwt@2:medium']);
    expect(ids('src/main/resources/config/application-prod.yml', 'jwt:\n  base64-secret: ${JWT_SECRET}\n')).toEqual([]);
  });

  it('reads a config password, but not a placeholder, an empty value or a reference', () => {
    expect(ids('application-prod.properties', 'spring.datasource.password=Sup3rS3cret!\n')).toEqual(['secret-config-password@1:high']);
    expect(ids('application-prod.properties', 'spring.datasource.password=\n')).toEqual([]);
    expect(ids('application-prod.properties', 'spring.datasource.password=${DB_PASSWORD}\n')).toEqual([]);
    expect(ids('application-local.yml', '    password: root123\n')).toEqual(['secret-config-password@1:low']);
  });

  it('flags credentialed CORS from any origin only when credentials are on', () => {
    const on = 'jhipster:\n  cors:\n    allowed-origins: "*"\n    allow-credentials: true\n';
    const off = 'jhipster:\n  cors:\n    allowed-origins: "*"\n    allow-credentials: false\n';
    expect(ids('src/main/resources/config/application-prod.yml', on)).toEqual(['config-cors-credentials-any-origin@3:high']);
    expect(ids('src/main/resources/config/application-prod.yml', off)).toEqual([]);
  });

  it('flags SQL built by concatenation, not a constant or a bound query', () => {
    const java = [
      'class Repo {',
      '  List<?> find(String name) {',
      '    return em.createNativeQuery("select * from users where name = \'" + name + "\'").getResultList();',
      '  }',
      '  List<?> bound(String name) {',
      '    return em.createNativeQuery("select * from users where name = :name").setParameter("name", name).getResultList();',
      '  }',
      '  void log(String name) { logger.info("user " + name); }',
      '}',
    ].join('\n');
    expect(ids('src/main/java/Repo.java', java)).toEqual(['injection-sql-concatenation@3:medium']);
  });

  it('flags trust-all TLS, NoOp password encoding, and predictable randomness only where it makes secrets', () => {
    expect(ids('src/main/java/Http.java', 'public void checkServerTrusted(X509Certificate[] c, String a) {}')).toEqual(['crypto-trust-all@1:high']);
    expect(ids('src/main/java/Sec.java', 'return NoOpPasswordEncoder.getInstance();')).toEqual(['crypto-no-op-password-encoder@1:high']);
    expect(ids('src/main/java/OtpService.java', 'int code = new Random().nextInt(999999);')).toEqual(['crypto-insecure-random@1:medium']);
    expect(ids('src/main/java/Shuffler.java', 'Collections.shuffle(list, new Random());')).toEqual([]);
  });

  it('flags Angular sanitiser bypasses and eval in TypeScript', () => {
    expect(ids('src/app/x.component.ts', 'this.html = this.sanitizer.bypassSecurityTrustHtml(value);')).toEqual(['frontend-bypass-sanitizer@1:medium']);
    expect(ids('src/app/x.ts', 'const f = eval(code);')).toEqual(['frontend-eval@1:medium']);
    expect(ids('src/app/x.ts', 'this.retrieval(x); // not eval')).toEqual([]);
  });

  it('knows which config files are production-like', () => {
    expect(productionConfig('src/main/resources/config/application-prod.yml')).toBe(true);
    expect(productionConfig('src/main/resources/config/application-stage.yml')).toBe(true);
    expect(productionConfig('src/main/resources/config/application.yml')).toBe(true);
    expect(productionConfig('src/main/resources/config/application-dev.yml')).toBe(false);
    expect(productionConfig('src/test/resources/config/application-test.yml')).toBe(false);
  });
});
