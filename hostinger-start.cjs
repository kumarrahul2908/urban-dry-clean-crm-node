// Hostinger's Node launcher require()s the entry file; the app is an ES module with top-level await, so load it through import().
import('./dist/jobs/hostingerBoot.js').catch((e) => { console.error(e); process.exit(1); });
