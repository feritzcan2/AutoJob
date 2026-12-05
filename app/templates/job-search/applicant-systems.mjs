// @ts-check
// Applicant tracking systems host forms for many employers, so their domain
// names the system, not the employer. Keys are registrable domains.
export const APPLICANT_SYSTEMS = new Map([
  ['applytojob.com', 'JazzHR'],
  ['ashbyhq.com', 'Ashby'],
  ['avature.net', 'Avature'],
  ['bamboohr.com', 'BambooHR'],
  ['breezy.hr', 'Breezy HR'],
  ['comeet.com', 'Comeet'],
  ['dayforcehcm.com', 'Dayforce'],
  ['dvinci-easy.com', 'd.vinci'],
  ['eightfold.ai', 'Eightfold'],
  ['factorialhr.com', 'Factorial'],
  ['gem.com', 'Gem'],
  ['greenhouse.io', 'Greenhouse'],
  ['hibob.com', 'HiBob'],
  ['homerun.co', 'Homerun'],
  ['icims.com', 'iCIMS'],
  ['jobvite.com', 'Jobvite'],
  ['jobylon.com', 'Jobylon'],
  ['join.com', 'JOIN'],
  ['lever.co', 'Lever'],
  ['myworkdayjobs.com', 'Workday'],
  ['onlyfy.jobs', 'onlyfy'],
  ['oraclecloud.com', 'Oracle'],
  ['personio.com', 'Personio'],
  ['personio.de', 'Personio'],
  ['pinpointhq.com', 'Pinpoint'],
  ['recruitee.com', 'Recruitee'],
  ['rippling.com', 'Rippling'],
  ['smartrecruiters.com', 'SmartRecruiters'],
  ['softgarden.io', 'softgarden'],
  ['successfactors.com', 'SuccessFactors'],
  ['successfactors.eu', 'SuccessFactors'],
  ['taleo.net', 'Taleo'],
  ['teamtailor.com', 'Teamtailor'],
  ['umantis.com', 'Umantis'],
  ['workable.com', 'Workable'],
  ['workday.com', 'Workday'],
  ['zohorecruit.com', 'Zoho Recruit'],
]);

// The registrable part of a host name: jobs.example.co.uk -> example.co.uk.
export function registrableDomain(hostname) {
  const labels = String(hostname ?? '')
      .toLowerCase()
      .replace(/\.$/, '')
      .split('.')
      .filter(Boolean),
    countrySecondLevel =
      labels.length > 2 &&
      labels.at(-1).length === 2 &&
      /^(ac|co|com|edu|gov|net|org)$/.test(labels.at(-2));
  return labels.length ? labels.slice(countrySecondLevel ? -3 : -2).join('.') : null;
}

/** The applicant system's name for a URL, or null for any other site. */
export function applicantSystem(url) {
  try {
    return APPLICANT_SYSTEMS.get(registrableDomain(new URL(url).hostname)) ?? null;
  } catch {
    return null;
  }
}

// A record's applicant system: the observed form first, then the listing itself.
export const recordApplicantSystem = (record) =>
  (record?.actionUrl && applicantSystem(record.actionUrl)) ||
  (record?.url && applicantSystem(record.url)) ||
  null;
