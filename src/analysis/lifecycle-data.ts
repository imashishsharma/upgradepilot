/**
 * Support lifecycles of the frameworks the report names, from endoflife.date
 * (https://endoflife.date/api/<product>.json), retrieved 2026-12-23.
 *
 * Generated, not written: the dates are endoflife.date's, copied by a script.
 * They are a dated external fact, and the report says so wherever it uses
 * one. Refresh by re-running the generator in docs/adr/0048 and bumping
 * RETRIEVED.
 */

export const LIFECYCLE_SOURCE = 'endoflife.date';
export const RETRIEVED = '2026-12-23';

export interface Cycle {
  /** The release line, e.g. "2.7" or "17". */
  cycle: string;
  released: string;
  /** End of free (community / OSS) support: a date, or false while supported. */
  eol: string | false;
  /** End of paid extended support, when the vendor offers one. */
  extended: string | null;
}

export const LIFECYCLES: Record<string, { name: string; cycles: Cycle[] }> = {
  'spring-boot': {
    name: 'Spring Boot',
    cycles: [
      { cycle: '4.2', released: '2026-11-30', eol: '2027-12-31', extended: '2028-12-31' },
      { cycle: '4.1', released: '2026-06-30', eol: '2027-07-31', extended: '2028-07-31' },
      { cycle: '4.0', released: '2025-11-30', eol: '2026-12-31', extended: '2027-12-31' },
      { cycle: '3.5', released: '2025-05-31', eol: '2026-06-30', extended: '2032-06-30' },
      { cycle: '3.4', released: '2024-11-30', eol: '2025-12-31', extended: '2026-12-31' },
      { cycle: '3.3', released: '2024-05-31', eol: '2025-06-30', extended: '2026-06-30' },
      { cycle: '3.2', released: '2023-11-30', eol: '2024-12-31', extended: '2025-12-31' },
      { cycle: '3.1', released: '2023-05-31', eol: '2024-06-30', extended: '2025-06-30' },
      { cycle: '3.0', released: '2022-11-24', eol: '2023-12-31', extended: '2024-12-31' },
      { cycle: '2.7', released: '2022-05-31', eol: '2023-06-30', extended: '2029-06-30' },
      { cycle: '2.6', released: '2021-11-17', eol: '2022-11-24', extended: '2024-02-24' },
      { cycle: '2.5', released: '2021-05-20', eol: '2022-05-19', extended: '2023-08-24' },
      { cycle: '2.4', released: '2020-11-12', eol: '2021-11-18', extended: '2023-02-23' },
      { cycle: '2.3', released: '2020-05-15', eol: '2021-05-20', extended: '2022-08-20' },
      { cycle: '2.2', released: '2019-10-16', eol: '2020-10-16', extended: '2022-01-16' },
      { cycle: '2.1', released: '2018-10-30', eol: '2019-10-30', extended: '2021-01-30' },
      { cycle: '2.0', released: '2018-03-01', eol: '2019-03-01', extended: '2020-06-01' },
      { cycle: '1.5', released: '2017-01-30', eol: '2019-08-06', extended: '2020-11-06' },
    ],
  },
  'angular': {
    name: 'Angular',
    cycles: [
      { cycle: '22', released: '2026-06-03', eol: '2028-06-30', extended: null },
      { cycle: '21', released: '2025-11-19', eol: '2027-06-30', extended: null },
      { cycle: '20', released: '2025-05-28', eol: '2026-11-28', extended: null },
      { cycle: '19', released: '2024-11-19', eol: '2026-05-19', extended: null },
      { cycle: '18', released: '2024-05-22', eol: '2025-11-21', extended: null },
      { cycle: '17', released: '2023-11-08', eol: '2025-05-15', extended: null },
      { cycle: '16', released: '2023-05-03', eol: '2024-11-08', extended: null },
      { cycle: '15', released: '2022-11-16', eol: '2024-05-18', extended: null },
      { cycle: '14', released: '2022-06-02', eol: '2023-11-18', extended: null },
      { cycle: '13', released: '2021-11-03', eol: '2023-05-04', extended: null },
      { cycle: '12', released: '2021-05-13', eol: '2022-11-12', extended: null },
      { cycle: '11', released: '2020-11-11', eol: '2022-05-11', extended: null },
      { cycle: '10', released: '2020-06-24', eol: '2021-12-24', extended: null },
      { cycle: '9', released: '2020-02-06', eol: '2021-08-06', extended: null },
    ],
  },
  'react': {
    name: 'React',
    cycles: [
      { cycle: '19', released: '2024-12-05', eol: false, extended: null },
      { cycle: '18', released: '2022-03-29', eol: false, extended: null },
      { cycle: '17', released: '2020-10-20', eol: false, extended: null },
      { cycle: '16', released: '2017-09-26', eol: false, extended: null },
      { cycle: '15', released: '2016-04-07', eol: false, extended: null },
    ],
  },
  'eclipse-temurin': {
    name: 'Java (Eclipse Temurin)',
    cycles: [
      { cycle: '27', released: '2026-09-22', eol: '2027-03-09', extended: null },
      { cycle: '26', released: '2026-03-23', eol: '2026-09-22', extended: null },
      { cycle: '25', released: '2025-09-22', eol: '2033-09-30', extended: null },
      { cycle: '24', released: '2025-03-20', eol: '2025-09-22', extended: null },
      { cycle: '23', released: '2024-09-17', eol: '2025-03-18', extended: null },
      { cycle: '22', released: '2024-03-20', eol: '2024-09-17', extended: null },
      { cycle: '21', released: '2023-10-10', eol: '2031-09-30', extended: null },
      { cycle: '20', released: '2023-03-23', eol: '2023-09-19', extended: null },
      { cycle: '19', released: '2022-09-26', eol: '2023-03-31', extended: null },
      { cycle: '18', released: '2022-03-24', eol: '2022-09-30', extended: null },
      { cycle: '17', released: '2021-09-22', eol: '2029-01-31', extended: null },
      { cycle: '11', released: '2021-08-01', eol: '2032-01-31', extended: null },
      { cycle: '16', released: '2021-07-30', eol: '2021-09-30', extended: null },
      { cycle: '8', released: '2021-07-29', eol: '2032-12-31', extended: null },
    ],
  },
  'nodejs': {
    name: 'Node.js',
    cycles: [
      { cycle: '26', released: '2026-05-05', eol: '2029-04-30', extended: null },
      { cycle: '25', released: '2025-10-15', eol: '2026-06-01', extended: null },
      { cycle: '24', released: '2025-05-06', eol: '2028-04-30', extended: null },
      { cycle: '23', released: '2024-10-16', eol: '2025-06-01', extended: null },
      { cycle: '22', released: '2024-04-24', eol: '2027-04-30', extended: null },
      { cycle: '21', released: '2023-10-17', eol: '2024-06-01', extended: null },
      { cycle: '20', released: '2023-04-18', eol: '2026-04-30', extended: null },
      { cycle: '19', released: '2022-10-18', eol: '2023-06-01', extended: null },
      { cycle: '18', released: '2022-04-19', eol: '2025-04-30', extended: null },
      { cycle: '17', released: '2021-10-19', eol: '2022-06-01', extended: null },
      { cycle: '16', released: '2021-04-20', eol: '2023-09-11', extended: null },
      { cycle: '15', released: '2020-10-20', eol: '2021-06-01', extended: null },
      { cycle: '14', released: '2020-04-21', eol: '2023-04-30', extended: null },
      { cycle: '13', released: '2019-10-22', eol: '2020-06-01', extended: null },
      { cycle: '12', released: '2019-04-23', eol: '2022-04-30', extended: null },
      { cycle: '11', released: '2018-10-23', eol: '2019-06-30', extended: null },
      { cycle: '10', released: '2018-04-24', eol: '2021-04-30', extended: null },
      { cycle: '9', released: '2017-10-31', eol: '2018-06-30', extended: null },
      { cycle: '8', released: '2017-05-30', eol: '2019-12-31', extended: null },
      { cycle: '7', released: '2016-10-25', eol: '2017-06-30', extended: null },
      { cycle: '6', released: '2016-04-26', eol: '2019-04-30', extended: null },
      { cycle: '5', released: '2015-10-30', eol: '2016-06-30', extended: null },
      { cycle: '4', released: '2015-09-09', eol: '2018-04-30', extended: null },
      { cycle: '3', released: '2015-08-04', eol: false, extended: null },
      { cycle: '2', released: '2015-05-04', eol: false, extended: null },
      { cycle: '1', released: '2015-01-20', eol: false, extended: null },
    ],
  },
};
