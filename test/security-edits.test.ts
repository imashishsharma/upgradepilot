import { describe, expect, it } from 'vitest';

import { bumpGradle, bumpMaven, hideStackTraces, secureRandom } from '../src/security/edits.js';

describe('security edits', () => {
  it('moves a Gradle version where it is declared: literal, map style, or the property it reads', () => {
    expect(bumpGradle("implementation 'org.yaml:snakeyaml:1.25'", null, 'org.yaml', 'snakeyaml', '1.25', '1.33')?.script).toBe(
      "implementation 'org.yaml:snakeyaml:1.33'",
    );
    expect(
      bumpGradle('implementation group: "org.yaml", name: "snakeyaml", version: "1.25"', null, 'org.yaml', 'snakeyaml', '1.25', '1.33')?.script,
    ).toBe('implementation group: "org.yaml", name: "snakeyaml", version: "1.33"');
    expect(
      bumpGradle('implementation "org.yaml:snakeyaml:${snakeyaml_version}"', 'snakeyaml_version=1.25\nother=1\n', 'org.yaml', 'snakeyaml', '1.25', '1.33')
        ?.properties,
    ).toBe('snakeyaml_version=1.33\nother=1\n');
    expect(bumpGradle("implementation 'org.yaml:snakeyaml'", null, 'org.yaml', 'snakeyaml', '1.25', '1.33')).toBeNull();
  });

  it("moves a Maven dependency's version, or its property, and leaves others alone", () => {
    const pom = [
      '<project><properties><jjwt.version>0.11.1</jjwt.version></properties><dependencies>',
      '<dependency><groupId>org.yaml</groupId><artifactId>snakeyaml</artifactId><version>1.25</version></dependency>',
      '<dependency><groupId>io.jsonwebtoken</groupId><artifactId>jjwt-api</artifactId><version>${jjwt.version}</version></dependency>',
      '</dependencies></project>',
    ].join('\n');
    expect(bumpMaven(pom, 'org.yaml', 'snakeyaml', '1.25', '1.33')).toContain('<artifactId>snakeyaml</artifactId><version>1.33</version>');
    expect(bumpMaven(pom, 'io.jsonwebtoken', 'jjwt-api', '0.11.1', '0.11.5')).toContain('<jjwt.version>0.11.5</jjwt.version>');
    expect(bumpMaven(pom, 'org.slf4j', 'slf4j-api', '1.7.30', '1.7.36')).toBeNull();
  });

  it('turns stack traces off, and makes Random secure with its import', () => {
    expect(hideStackTraces('server:\n  error:\n    include-stacktrace: always\n')).toBe('server:\n  error:\n    include-stacktrace: never\n');
    expect(hideStackTraces('server.error.include-stacktrace=never\n')).toBeNull();
    const fixed = secureRandom('package a.b;\n\nimport java.util.Random;\n\nclass Otp { int c = new Random().nextInt(9); }\n')!;
    expect(fixed).toContain('new SecureRandom().nextInt(9)');
    expect(fixed).toContain('import java.security.SecureRandom;');
  });
});

describe('transitive pins', () => {
  it('adds a Gradle constraint inside the top-level dependencies block, once', async () => {
    const { addGradleConstraint } = await import('../src/security/edits.js');
    const script = "buildscript {\n    dependencies {\n        classpath 'x:y:1'\n    }\n}\ndependencies {\n    implementation 'a:b:1'\n}\n";
    const next = addGradleConstraint(script, 'org.yaml', 'snakeyaml', '1.33', 'CVE-2022-1471', false)!;
    expect(next).toContain("dependencies {\n    constraints {\n        implementation('org.yaml:snakeyaml:1.33') { because 'CVE-2022-1471' }\n    }\n    implementation 'a:b:1'");
    expect(addGradleConstraint(next, 'org.yaml', 'snakeyaml', '1.33', 'x', false)).toBeNull();
    const second = addGradleConstraint(next, 'com.x', 'y', '2.1', 'CVE-2', false)!;
    expect(second.match(/constraints \{/g)).toHaveLength(1);
  });

  it('adds a Maven managed version before any BOM import, or creates the block', async () => {
    const { addMavenManaged } = await import('../src/security/edits.js');
    const withBlock = '<project>\n    <dependencyManagement>\n        <dependencies>\n            <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-dependencies</artifactId><version>2.7.18</version><type>pom</type><scope>import</scope></dependency>\n        </dependencies>\n    </dependencyManagement>\n</project>';
    const next = addMavenManaged(withBlock, 'org.yaml', 'snakeyaml', '1.33')!;
    expect(next.indexOf('<artifactId>snakeyaml</artifactId>')).toBeLessThan(next.indexOf('spring-boot-dependencies'));
    const without = addMavenManaged('<project>\n    <dependencies>\n    </dependencies>\n</project>', 'org.yaml', 'snakeyaml', '1.33')!;
    expect(without).toMatch(/<dependencyManagement>\s*<dependencies>\s*<dependency>\s*<groupId>org\.yaml<\/groupId>/);
  });
});
