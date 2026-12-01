import { registerHooks } from '@omniqa/sdk';

// Everything product-specific about this app's login lives here, as data. The SDK drives it.
registerHooks({
  root: import.meta.dirname + '/..',
  auth: (cfg) => ({
    start: '/',
    authOrigin: cfg.authUrl ?? 'http://localhost:4200',
    username: { label: 'Username' },
    password: { label: 'Password' },
    submit: 'Sign in',
    captcha: {
      image: { role: 'img', name: 'Captcha' },
      input: { label: 'Enter the characters shown' },
      wrong: /Wrong captcha/,
      hint: 'Read the 5 characters (A-Z, 2-9) in this captcha image.',
    },
    badCredentials: /Invalid username or password/,
    invalidDialog: { text: /Session Invalid/, dismiss: 'OK' },
  }),
  // Lane-owned interrupts: product popups the SDK has no business knowing about.
  setup: (ui) => ui.onInterrupt('whats-new', /What's new/, (u) => u.tap('Got it')),
});
