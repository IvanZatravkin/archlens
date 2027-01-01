const { test } = require('node:test');
const pictureFacts = require('./support/picture-facts.cjs');
const pictureCoverage = require('./support/picture-coverage.cjs');
const pictureCli = require('./support/picture-cli.cjs');
const pictureViews = require('./support/picture-views.cjs');

pictureFacts.registerInitialFacts(test);
pictureViews.registerCardPictureParity(test, pictureFacts.getReport);
pictureViews.registerLinkChangesButterfly(test, pictureFacts.getReport);
pictureViews.registerPictureMode(test, pictureFacts.getReport, pictureCli.createCliScenario);
pictureViews.registerDrawnMarks(test, pictureFacts.getReport);
pictureFacts.registerFolderFacts(test);
pictureFacts.registerCluster(test);
pictureCoverage.registerCoverageView(test, pictureFacts.getReport, pictureViews);
pictureCli.registerCoverageCli(test, pictureFacts.getReport, pictureCoverage);
pictureFacts.registerCoChange(test);
pictureViews.registerQuietChangesTreemap(test, pictureFacts.getReport, pictureCli.createCliScenario);
pictureViews.registerLinkChangesList(test);
pictureViews.registerPictureContainment(test, pictureFacts.getReport, pictureCli.createCliScenario);
