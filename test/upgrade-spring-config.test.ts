import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { categoriseText } from '../src/upgrade/categories.js';
import { renameRemovedDialects } from '../src/upgrade/known-fixes.js';
import { profileGroups, setYamlKey } from '../src/upgrade/spring-config.js';

const MAIN = `# Spring Boot configuration
spring:
  application:
    name: app
  profiles:
    # Filled in by the build
    active: #spring.profiles.active#
  jmx:
    enabled: false
server:
  port: 8080
`;

const LOCAL = `# local
spring:
  profiles:
    active: local
    include:
      - swagger
      # Uncomment to activate TLS
      #- tls
  datasource:
    url: jdbc:mysql://localhost/app
`;

describe('profile keys a profile-specific file may not set (Spring Boot 2.4+)', () => {
  it('moves include into a group on the main file, drops active, and keeps the rest of both files', () => {
    const result = profileGroups({ 'application.yml': MAIN, 'application-local.yml': LOCAL, 'application-prod.yml': 'spring:\n  profiles:\n    include: swagger, metrics\n' })!;
    expect(result.changed.sort()).toEqual(['application-local.yml', 'application-prod.yml', 'application.yml']);

    const main = parse(result.files['application.yml']!);
    expect(main.spring.profiles.group).toEqual({ local: ['swagger'], prod: ['swagger', 'metrics'] });
    expect(main.spring.application.name).toBe('app');
    expect(main.server.port).toBe(8080);
    expect(result.files['application.yml']).toContain('# Filled in by the build');

    const local = parse(result.files['application-local.yml']!);
    expect(local.spring.profiles).toBeUndefined();
    expect(local.spring.datasource.url).toBe('jdbc:mysql://localhost/app');
    expect(result.files['application-local.yml']).toContain('# local');

    expect(parse(result.files['application-prod.yml']!) ?? {}).toEqual({});
    expect(result.notes).toEqual([
      'application-local.yml set spring.profiles.active: local, which Spring Boot ignores in a profile-specific file; it was removed.',
    ]);
  });

  it('changes nothing when no profile-specific file sets those keys', () => {
    expect(profileGroups({ 'application.yml': MAIN, 'application-local.yml': 'server:\n  port: 8081\n' })).toBeNull();
  });

  it('leaves a file it cannot rewrite exactly alone: several documents, or no main file to group in', () => {
    expect(profileGroups({ 'application.yml': MAIN, 'application-local.yml': '---\nspring:\n  profiles:\n    include: a\n---\nb: 1\n' })).toBeNull();
    expect(profileGroups({ 'application-local.yml': LOCAL })).toBeNull();
  });
});

describe('Hibernate dialects named for a database version (removed in Hibernate 7)', () => {
  it('renames each to the unversioned dialect, and leaves the unversioned ones and H2 alone', () => {
    const text = [
      'database-platform: org.hibernate.dialect.MySQL8Dialect',
      'hibernate.dialect=org.hibernate.dialect.PostgreSQL95Dialect',
      'a: org.hibernate.dialect.Oracle12cDialect',
      'b: org.hibernate.dialect.MySQL57InnoDBDialect',
      'c: org.hibernate.dialect.MySQLDialect',
      'd: org.hibernate.dialect.H2Dialect',
    ].join('\n');
    const result = renameRemovedDialects(text)!;
    expect(result.text.split('\n')).toEqual([
      'database-platform: org.hibernate.dialect.MySQLDialect',
      'hibernate.dialect=org.hibernate.dialect.PostgreSQLDialect',
      'a: org.hibernate.dialect.OracleDialect',
      'b: org.hibernate.dialect.MySQLDialect',
      'c: org.hibernate.dialect.MySQLDialect',
      'd: org.hibernate.dialect.H2Dialect',
    ]);
    expect(renameRemovedDialects('c: org.hibernate.dialect.MySQLDialect')).toBeNull();
  });

  it('recognises the start-up failure', () => {
    expect(categoriseText('Caused by: java.lang.ClassNotFoundException: Could not load requested class: org.hibernate.dialect.MySQL8Dialect').id).toBe('hibernate-removed-dialect');
  });
});

describe('setting one nested key by editing lines only', () => {
  it('adds under the deepest parent that exists, and changes no other line', () => {
    const text = '# app\nspring:\n  application:\n    name: app\n  # jpa next\n  jpa:\n    open-in-view: false\nserver:\n  port: 8080\n';
    expect(setYamlKey(text, ['spring', 'main', 'allow-circular-references'], 'true')).toBe(
      '# app\nspring:\n  application:\n    name: app\n  # jpa next\n  jpa:\n    open-in-view: false\n  main:\n    allow-circular-references: true\nserver:\n  port: 8080\n',
    );
    expect(setYamlKey('spring:\n  main:\n    banner-mode: off\n', ['spring', 'main', 'allow-circular-references'], 'true')).toBe(
      'spring:\n  main:\n    banner-mode: off\n    allow-circular-references: true\n',
    );
    expect(setYamlKey('server:\n  port: 1\n', ['spring', 'main', 'allow-circular-references'], 'true')).toBe(
      'server:\n  port: 1\nspring:\n  main:\n    allow-circular-references: true\n',
    );
    expect(setYamlKey('spring:\n  main:\n    allow-circular-references: false\n', ['spring', 'main', 'allow-circular-references'], 'true')).toBeNull();
  });

  it('recognises the start-up failure', () => {
    expect(categoriseText('The dependencies of some of the beans in the application context form a cycle:').id).toBe('circular-references');
  });
});
