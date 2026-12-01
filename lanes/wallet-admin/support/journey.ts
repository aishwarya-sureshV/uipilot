import { registerJourneySteps } from '../../../packages/agent/src/cucumber.ts';

// The only cucumber glue this lane needs: one generic step library for every agent-emitted feature.
registerJourneySteps(import.meta.dirname + '/..');
