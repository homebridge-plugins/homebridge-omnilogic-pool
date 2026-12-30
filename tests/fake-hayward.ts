import axios from 'axios';
import { BIG_POOL } from './big-pool';
import { FakeCloud } from './fake-cloud';

/** Loaded before the page's server, so its requests never leave this computer. */
const cloud = new FakeCloud();
cloud.msp = BIG_POOL;
axios.defaults.adapter = async (config) => {
  if (config.url) {
    const { email, password } = JSON.parse(config.data);
    if (password === 'slow') await new Promise((resolve) => setTimeout(resolve, 60_000));
    cloud.loginStatus = password === 'pw' ? 200 : 401;
    cloud.loginError = email === 'offline@example.com' ? 'ENOTFOUND' : null;
    cloud.sites = email === 'empty@example.com' ? [] : [9];
    return cloud.answerSignIn(config);
  }
  return cloud.answer(config);
};
