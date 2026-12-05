import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applicantSystem,
  recordApplicantSystem,
  registrableDomain,
} from '../app/templates/job-search/applicant-systems.mjs';

test('registrable domains keep country second-level labels', () => {
  assert.equal(registrableDomain('jobs.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('acme.wd3.myworkdayjobs.com'), 'myworkdayjobs.com');
  assert.equal(registrableDomain('Boards.Greenhouse.io.'), 'greenhouse.io');
  assert.equal(registrableDomain('localhost'), 'localhost');
  assert.equal(registrableDomain(''), null);
});

test('applicant systems are named from any of their hosts', () => {
  assert.equal(applicantSystem('https://job-boards.eu.greenhouse.io/acme/jobs/1'), 'Greenhouse');
  assert.equal(applicantSystem('https://jobs.lever.co/acme/123'), 'Lever');
  assert.equal(applicantSystem('https://acme.wd3.myworkdayjobs.com/en-US/careers'), 'Workday');
  assert.equal(applicantSystem('https://acme.jobs.personio.de/job/1'), 'Personio');
  assert.equal(applicantSystem('https://careers.example.com/apply'), null);
  assert.equal(applicantSystem('not a url'), null);
  assert.equal(applicantSystem(undefined), null);
});

test('a record names the system of its observed form before its listing', () => {
  assert.equal(
    recordApplicantSystem({
      url: 'https://apply.workable.com/acme/j/1',
      actionUrl: 'https://jobs.lever.co/acme/1/apply',
    }),
    'Lever',
  );
  assert.equal(
    recordApplicantSystem({
      url: 'https://apply.workable.com/acme/j/1',
      actionUrl: 'https://acme.example/apply',
    }),
    'Workable',
  );
  assert.equal(recordApplicantSystem({url: 'https://www.example.test/jobs/1'}), null);
  assert.equal(recordApplicantSystem(null), null);
});
