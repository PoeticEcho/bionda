// PR builds serve the HTTP API without Cron, production storage or web push.
import worker from './worker.js';

export default {
  fetch(request, env, ctx) {
    return worker.fetch(request, {
      ...env,
      WEATHER_ALERT_COLLECTION: undefined,
      AWS_REFRESH: undefined,
      ALERT_COLLECTION_READS: '0',
      ROAD_WEB_PUSH: 'off'
    }, ctx);
  }
};
