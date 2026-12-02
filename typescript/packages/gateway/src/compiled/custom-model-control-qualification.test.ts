// Custom-model control: production qualification on the suite's shared gateway
// (custom-model-control.fixtures.ts), from bad consent and upstream faults to a
// human device start and shutdown. custom-model-control.test.ts runs the
// publication cases against a shared gateway of its own.
import { describeSharedGateway } from './custom-model-control.fixtures.js';

describeSharedGateway('qualification');
