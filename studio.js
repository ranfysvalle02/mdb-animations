import { checkConnection, initVoice } from './js/core.js';
import { rebuildAll } from './js/render.js';
import { buildStarters, initCanvas } from './js/canvas.js';
import { initAiFlows } from './js/ai-flows.js';
import { initLibrary, renderTypeFilters, renderAssetFilters, renderSearchHints } from './js/library.js';
import { initAsset, renderSaveKind } from './js/asset.js';
import { initShell, boot } from './js/shell.js';

initVoice();
initCanvas();
initAiFlows();
initLibrary();
initAsset();
initShell();

buildStarters();
renderTypeFilters();
renderAssetFilters();
renderSearchHints();
rebuildAll();
renderSaveKind();
checkConnection();
boot();
