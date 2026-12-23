import { describe, expect, it } from 'vitest';

import { latestBootLines, setBootVersionGradle, setBootVersionMaven } from '../src/upgrade/boot-version.js';

describe('moving the Spring Boot version past the recipe', () => {
  it('edits Gradle where the version is declared: plugins block, gradle.properties, ext, buildscript, version catalog', () => {
    expect(setBootVersionGradle({ script: "plugins {\n    id 'org.springframework.boot' version '4.0.3'\n}\n", properties: null, catalog: null }, '4.0.3', '4.2.1')).toEqual({
      script: "plugins {\n    id 'org.springframework.boot' version '4.2.1'\n}\n",
      properties: null,
      catalog: null,
    });
    expect(setBootVersionGradle({ script: "id 'org.springframework.boot' version \"${springBootVersion}\"\n", properties: 'springBootVersion=4.0.3\nother=4.0.3\n', catalog: null }, '4.0.3', '4.2.1')?.properties).toBe(
      'springBootVersion=4.2.1\nother=4.0.3\n',
    );
    expect(setBootVersionGradle({ script: "ext {\n    spring_boot_version = '4.0.3'\n}\n", properties: null, catalog: null }, '4.0.3', '4.2.1')?.script).toBe("ext {\n    spring_boot_version = '4.2.1'\n}\n");
    expect(
      setBootVersionGradle({ script: 'classpath("org.springframework.boot:spring-boot-gradle-plugin:4.0.3")\n', properties: null, catalog: null }, '4.0.3', '4.2.1')?.script,
    ).toBe('classpath("org.springframework.boot:spring-boot-gradle-plugin:4.2.1")\n');
    expect(setBootVersionGradle({ script: 'plugins { alias(libs.plugins.boot) }\n', properties: null, catalog: '[versions]\nspring-boot = "4.0.3"\n' }, '4.0.3', '4.2.1')?.catalog).toBe(
      '[versions]\nspring-boot = "4.2.1"\n',
    );
    expect(setBootVersionGradle({ script: 'plugins {}\n', properties: null, catalog: null }, '4.0.3', '4.2.1')).toBeNull();
  });

  it('edits Maven: the starter parent, an imported BOM, or the property — and nothing else at that version', () => {
    const parent = '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>4.0.3</version></parent><dependencies><dependency><artifactId>x</artifactId><version>4.0.3</version></dependency></dependencies></project>';
    expect(setBootVersionMaven(parent, '4.0.3', '4.2.1')).toBe(parent.replace('<version>4.0.3</version></parent>', '<version>4.2.1</version></parent>'));
    const bom = '<dependencyManagement><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-dependencies</artifactId><version>4.0.3</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>';
    expect(setBootVersionMaven(bom, '4.0.3', '4.2.1')).toContain('<artifactId>spring-boot-dependencies</artifactId><version>4.2.1</version>');
    expect(setBootVersionMaven('<properties><spring-boot.version>4.0.3</spring-boot.version></properties>', '4.0.3', '4.2.1')).toBe(
      '<properties><spring-boot.version>4.2.1</spring-boot.version></properties>',
    );
    expect(setBootVersionMaven('<project/>', '4.0.3', '4.2.1')).toBeNull();
  });

  it('reads the released lines from Maven Central metadata, newest patch of each, no milestones', () => {
    const xml = '<metadata><versioning><versions><version>3.5.9</version><version>4.0.0</version><version>4.0.3</version><version>4.1.0</version><version>4.2.0-M1</version><version>4.2.0-RC1</version><version>4.2.0</version><version>4.2.1</version><version>5.0.0-M1</version></versions></versioning></metadata>';
    expect(latestBootLines(xml)).toEqual(
      new Map([
        ['3.5', '3.5.9'],
        ['4.0', '4.0.3'],
        ['4.1', '4.1.0'],
        ['4.2', '4.2.1'],
      ]),
    );
  });
});

describe('upgrade targets past the recipe', () => {
  const lines = new Map([
    ['3.5', '3.5.9'],
    ['4.0', '4.0.3'],
    ['4.1', '4.1.4'],
    ['4.2', '4.2.1'],
    ['5.0', '5.0.0'],
  ]);

  it('takes a recipe line as it is, and a later line as the recipe plus a version move', async () => {
    const { resolveTarget } = await import('../src/upgrade/targets.js');
    expect(resolveTarget('3.5', null)).toMatchObject({ boot: '3.5', recipe: 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5' });
    expect(resolveTarget('3.5', null).landOn).toBeUndefined();
    expect(resolveTarget('4.2', lines)).toMatchObject({ boot: '4.2', recipe: 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0', landOn: '4.2.1', minJava: 17 });
    expect(resolveTarget('4.1', lines).landOn).toBe('4.1.4');
  });

  it('reads latest as the newest line a recipe major reaches: not a major with no recipe yet', async () => {
    const { resolveTarget } = await import('../src/upgrade/targets.js');
    expect(resolveTarget('latest', lines)).toMatchObject({ id: 'latest', boot: '4.2', landOn: '4.2.1' });
    expect(() => resolveTarget('5.0', lines)).toThrow(/unknown target "5.0"/);
    expect(() => resolveTarget('latest', null)).toThrow(/Maven Central/);
  });
});
