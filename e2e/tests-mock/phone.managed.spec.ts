import { test } from '@playwright/test';
import { managedSpecs } from '../mock/managedSpec.js';

// re-review 2: the managed screens are checked on the narrowest phone, 360 px
test.use({ viewport: { width: 360, height: 780 } });

managedSpecs('phone');
