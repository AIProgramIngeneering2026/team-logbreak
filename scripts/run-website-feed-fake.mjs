import { fakeScenario, startWebsiteFeedFake } from '../support/website-feed-fake.mjs';

const scenario = process.env.FAKE_SCENARIO ?? 'success';
const port = Number(process.env.FAKE_PORT ?? 3001);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('Invalid FAKE_PORT');
const fake = await startWebsiteFeedFake({ responses: fakeScenario(scenario), port });
console.log(`Website feed fake: ${fake.baseUrl}/publications, scenario=${scenario}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fake.close(); });
