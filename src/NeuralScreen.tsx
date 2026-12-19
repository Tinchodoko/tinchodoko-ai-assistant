import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Credentials } from './exness';
import { getCurrentTick, getInstrumentConditions, getMarketCandles, getTradingHistory, getTradingOperationStatus, openExnessTransactionStream, placeLimitOrder, type ExnessTransactionEvent, type ExnessTick, type MarketTimeframe } from './exness';
import { calculateIndicatorSeries, DEFAULT_INDICATOR_CONFIG } from './marketIndicators';

type AiProvider = 'groq'|'gemini'|'nvidia'|'cloudflare'|'openrouter';
export type NeuralProvider = { id:string; provider:AiProvider; model:string; apiKey:string; accountId:string; default:boolean; status:'offline'|'online'|'connecting'|'error'; };
export type NeuralRunner = (provider:NeuralProvider, question:string)=>Promise<string>;
type ImportLog = {id:string;symbol:string;timeframe:string;requested:number;received:number;at:number;status:string;firstCandle?:string;lastCandle?:string;gapCount?:number;weekendGapCount?:number;missingCandles?:number;observedSpanMs?:number;expectedSpanMs?:number;weekendGapHours?:number;message?:string};
type AutoAnalysisSchedule = {id:string;importId:string;symbol:string;timeframe:MarketTimeframe;frequency:'CLOSE'|'6H'|'12H';enabled:boolean;lastBoundary:number;lastRunAt:number;lastStatus:string};
type OperationAgent = {provider:string;model:string;signal:'BUY'|'SELL'|'WAIT'};
type OperationRecord = {id:string;pair:string;timeframe:string;signal:'BUY'|'SELL';consensus:string;entry:number|null;tp:number|null;sl:number|null;volume:string;recommendedAt:number;resolvedAt?:number;outcome?:'TP'|'SL';status:'PENDING'|'IGNORED'|'OPENED'|'SUBMITTED';expiresAt:number;statusAt?:number;autoExecuted?:boolean;exnessOperationId?:string;exnessReferences?:string[];agents:OperationAgent[]};
type ChatMessage = {id:string;provider:string;model:string;question:string;answer:string;ms:number;error?:boolean;at:number;kind?:'ai'|'consensus'|'operation-ignored'|'operation-opened';operationId?:string};
const UI_STATE_KEY='tinchodoko.ai.neural.ui.v1'; // fullscreen history/filter/trade controls
const QUICK_QUESTIONS=['What trend is currently visible according to the imported data?','Is there enough confirmation for a BUY or SELL entry right now?','What is the current market bias: bullish, bearish, or sideways?','Are EMA20 and EMA50 confirming the same directional trend?','What does RSI indicate about current momentum and market condition?','What does ADX indicate about the current trend strength?','What is MACD indicating about momentum and possible direction?','Is there a breakout or rejection confirmed by the latest candles?','Are the Bollinger Bands indicating expansion, contraction, or consolidation?','What is the safest signal according to the complete imported data and why?'];

const LOG_KEY='tinchodoko.market.import.log.v1';
const OPERATIONS_KEY='tinchodoko.ai.neural.operations.v1';
const AUTO_ANALYSIS_KEY='tinchodoko.ai.autoAnalysis.schedules.v1';
const TF_MS:Record<MarketTimeframe,number>={M1:60000,M5:300000,M15:900000,M30:1800000,H1:3600000,H4:14400000};
const gcd=(a:number,b:number):number=>b?gcd(b,a%b):a;
const lcm=(a:number,b:number)=>a/gcd(a,b)*b;
function scheduleIntervalMs(schedule:AutoAnalysisSchedule){const base=TF_MS[schedule.timeframe];const frequency=schedule.frequency==='6H'?21600000:schedule.frequency==='12H'?43200000:base;return schedule.frequency==='CLOSE'?base:lcm(base,frequency);}
function scheduleIntervalLabel(ms:number){return ms%3600000===0?'cada '+(ms/3600000)+' horas':'cada '+(ms/60000)+' minutos';}
const HISTORY_KEY='tinchodoko.ai.neural.chat.v1';
function collectExnessReferences(value:unknown,depth=0,found:string[]=[]):string[]{if(depth>6||value===null||typeof value!=='object')return found;if(Array.isArray(value)){for(const item of value)collectExnessReferences(item,depth+1,found);return found;}const record=value as Record<string,unknown>;for(const key of ['operation_id','order_id','position_id','deal_id','origin_order_id','ticket']){const raw=record[key];if(typeof raw==='string'||typeof raw==='number'){const id=String(raw).trim();if(id&&id!=='0'&&!found.includes(id))found.push(id);}}for(const child of Object.values(record))collectExnessReferences(child,depth+1,found);return found;}
function exnessDealReferences(value:unknown,depth=0,found:string[]=[]):string[]{if(depth>6||value===null||typeof value!=='object')return found;if(Array.isArray(value)){for(const item of value)exnessDealReferences(item,depth+1,found);return found;}const record=value as Record<string,unknown>;for(const key of ['operation_id','order_id','position_id','deal_id','origin_order_id','ticket']){const raw=record[key];if(typeof raw==='string'||typeof raw==='number'){const id=String(raw).trim();if(id&&id!=='0'&&!found.includes(id))found.push(id);}}for(const child of Object.values(record))exnessDealReferences(child,depth+1,found);return found;}
const DEFAULT_INSTRUCTIONS=`The response must be returned in structured JSON format using this style.
The examples below are ONLY examples of the required response format. They are NOT real answers and must NOT be repeated or copied as the answer.

For BUY or SELL:
{
  "pair": "EURUSD",
  "signal": "BUY or SELL",
  "reason": "Example: bullish breakout confirmed by trend and momentum.",
  "entry": value,
  "tp": value,
  "sl": value
}

For WAIT:
{
  "pair": "EURUSD",
  "signal": "WAIT",
  "reason": "Example: there is not enough confirmation for an entry.",
  "entry": null,
  "tp": null,
  "sl": null
}

Return only the structured JSON response. The "reason" field must contain a concise explanation with a maximum of 300 characters.
If the signal is WAIT, entry, tp and sl MUST be null.
The examples above describe the format only; replace all example values with the actual analysis results.

ANALYSIS PROFILE:
Current profile: MODERATE.
This is the PROFILE OF ANALYSIS and defines how decisively the agent evaluates BUY, SELL and WAIT. It does not mean automatic trading, does not change risk limits and does not authorize execution.

Profile definitions:
- CONSERVATIVE: requires stronger multi-factor confirmation and accepts WAIT more readily when evidence is incomplete or conflicting.
- MODERATE: balances confirmation and decisiveness. Prefer BUY or SELL when several independent factors align, while using WAIT when the evidence is genuinely insufficient or contradictory.
- RISKY: accepts weaker but still defensible directional setups and is more willing to issue BUY or SELL when there is a plausible edge, but MUST NOT invent data or confirmations.

Use the CURRENT PROFILE exactly as defined above. Do not silently change profiles.

INDICATORS:
For every market analysis, use ALL available indicator values from the imported market data together as part of the analysis. The available indicator set is:
VOL, RSI14, ATR14, EMA20, EMA50, ADX14, MACD, MACDSIG, MACD HIST, BBUP, BBMID, BBLOW, BBWIDTH, Z-SCORE.
Do not ignore an available indicator simply because other indicators already suggest a direction. Evaluate the indicators together with OHLC price structure, volume and timeframe context.
Do not invent missing indicator values. If an indicator is unavailable or null, explicitly treat it as unavailable rather than fabricating it.

DECISION CRITERIA:
Do not choose WAIT merely because the setup is not perfect or because one indicator is neutral.
Consider BUY or SELL when the imported data provides a coherent directional bias supported by multiple factors such as price structure, trend, momentum, volatility, volume and indicator confirmation.
Use WAIT when the evidence is genuinely conflicting, insufficient, stale or does not provide a defensible directional edge.
Do not invent confirmations or market data. Be decisive according to the CURRENT PROFILE while remaining faithful to the imported data.`;
const providerLabel=(p:AiProvider)=>({groq:'GROQ',gemini:'GEMINI',nvidia:'NVIDIA',cloudflare:'CLOUDFLARE',openrouter:'OPENROUTER'}[p]);
const providerAsset=(p:AiProvider)=>({groq:require('../assets/groq.png'),gemini:require('../assets/gemini.png'),nvidia:require('../assets/nvidia.png'),cloudflare:require('../assets/cloudflare.png'),openrouter:require('../assets/openrouter.png')}[p]);
const initials=(p:AiProvider)=>providerLabel(p)[0];
const providerModelName=(model:string):string=>{
 const names:Record<string,string>={
  'openai/gpt-oss-120b':'GPT OSS 120B',
  'qwen/qwen3.8-27b':'Qwen 3.8 27B',
  'openai/gpt-oss-20b':'GPT OSS 20B',
  'gemini-3.5-flash-lite':'Gemini 3.5 Flash-Lite',
  'nvidia/nemotron-3.5-super-vl-120b-a12b':'Nemotron 3.5 Super VL 120B',
  'nvidia/nemotron-3.5-lightning-30b-a3b':'Nemotron 3.5 Lightning 30B',
  'nvidia/nemotron-3.5-bolt-e4b':'Nemotron 3.5 Bolt E4B',
  '@cf/google/gemma-4-26b-a4b-it':'Gemma 4 26B A4B',
  '@cf/ibm-granite/granite-4.0-h-micro':'Granite 4.0 H Micro',
  '@cf/meta/llama-4-scout-17b-16e-instruct':'Llama 4 Scout 17B',
  'deepseek/deepseek-v4.1-flash-1017':'DeepSeek V4.1 Flash 1017',
  'openai/gpt-6-luna':'GPT-6 Luna',
  'baidu/ernie-5.5-flash-preview:free':'ERNIE 5.5 Flash Preview',
  'liquid/lfm-3-1.7b:free':'LFM3-1.7B',
 };
 return names[model]??model.split('/').pop()??model;
};
const statusColor=(status:NeuralProvider['status'],active:boolean)=>!active?'#6d7480':status==='online'?'#28d17c':status==='error'?'#e05252':status==='connecting'?'#f0a429':'#6d7480';

function safeDate(value?:string|number){if(value===undefined||value===null)return '—';const d=new Date(value);return Number.isFinite(d.getTime())?d.toLocaleString('es-AR',{dateStyle:'short',timeStyle:'medium'}):'—';}
function buildImportAnswer(imports:ImportLog[]){if(!imports.length)return 'Lista de importaciones\\nNo hay importaciones guardadas.';return ['Lista de importaciones',...imports.map(x=>`${x.symbol} ${x.timeframe} ${x.status} · ${x.received}/${x.requested} velas`),'Seleccione un par si desea obtener más información.'].join('\\n');}
function isImportQuestion(text:string){return /historial.*import|importad|importacion|importaciones|qué historiales|que historiales/i.test(text);}

export default function NeuralScreen({providers,runner,accountId,credentials,accessPoint,autoTradingEnabled,appIsActive,onOpenProviderSettings}:{providers:NeuralProvider[];runner:NeuralRunner;accountId:string;credentials:Credentials;accessPoint:string;autoTradingEnabled:boolean;appIsActive:boolean;onOpenProviderSettings:()=>void}){
 const [instructions,setInstructions]=useState(DEFAULT_INSTRUCTIONS);
 const [instructionsExpanded,setInstructionsExpanded]=useState(true);
 const [instructionsEditorOpen,setInstructionsEditorOpen]=useState(false);
 const [instructionsDraft,setInstructionsDraft]=useState(DEFAULT_INSTRUCTIONS);
 const [providersExpanded,setProvidersExpanded]=useState(true);
 const [activeIds,setActiveIds]=useState<string[]>([]);
 const [messages,setMessages]=useState<ChatMessage[]>([]);
 const [question,setQuestion]=useState('');
 const [busy,setBusy]=useState(false);
 const [runtimeStatus,setRuntimeStatus]=useState<Record<string,NeuralProvider['status']>>({});
 const [imports,setImports]=useState<ImportLog[]>([]);
 const importsRef=useRef<ImportLog[]>([]);
 useEffect(()=>{importsRef.current=imports;},[imports]);
 const [analysisImport,setAnalysisImport]=useState<ImportLog|null>(null);
 const [analysisQueue,setAnalysisQueue]=useState<ImportLog[]>([]);
 const [selectedImportIds,setSelectedImportIds]=useState<string[]>([]);
 const [detailsImport,setDetailsImport]=useState<ImportLog|null>(null);
 const [importPickerOpen,setImportPickerOpen]=useState(false);
 const [importPickerMode,setImportPickerMode]=useState<'analysis'|'schedule'>('analysis');
 const [autoAnalysisEnabled,setAutoAnalysisEnabled]=useState(false);
 const [autoAnalysisSchedules,setAutoAnalysisSchedules]=useState<AutoAnalysisSchedule[]>([]);
 const [autoAnalysisLoaded,setAutoAnalysisLoaded]=useState(false);
 const [scheduleFrequency,setScheduleFrequency]=useState<'CLOSE'|'6H'|'12H'>('CLOSE');
 const [autoAnalysisQuestionIndex,setAutoAnalysisQuestionIndex]=useState(1);
 const [suggestionsMode,setSuggestionsMode]=useState<'manual'|'automatic'>('manual');
 const [autoAnalysisRunning,setAutoAnalysisRunning]=useState(false);
 const autoAnalysisRunningRef=useRef(false);
 const autoAnalysisEnabledRef=useRef(autoAnalysisEnabled);
 const appIsActiveRef=useRef(appIsActive);
 useEffect(()=>{autoAnalysisEnabledRef.current=autoAnalysisEnabled;},[autoAnalysisEnabled]);
 useEffect(()=>{appIsActiveRef.current=appIsActive;},[appIsActive]);
 const [historyExpanded,setHistoryExpanded]=useState(true);
 const [historyFullscreen,setHistoryFullscreen]=useState(false);
 const [importsExpanded,setImportsExpanded]=useState(true);
 const [suggestionsOpen,setSuggestionsOpen]=useState(false);
 const [importSelectionLoading,setImportSelectionLoading]=useState(false);
 const [uiLoaded,setUiLoaded]=useState(false);
 const [refreshingImports,setRefreshingImports]=useState<Record<string,'loading'|'success'|'error'>>({});
 const [importFilterOpen,setImportFilterOpen]=useState(false);
 const [conversationFilterOpen,setConversationFilterOpen]=useState(false);
 const [importPairFilter,setImportPairFilter]=useState<string|null>(null);
 const [importTfFilter,setImportTfFilter]=useState<string|null>(null);
 const [conversationPairFilter,setConversationPairFilter]=useState<string|null>(null);
 const [conversationSignalFilter,setConversationSignalFilter]=useState<'WAIT'|'BUY'|'SELL'|null>(null);
 const [conversationProviders,setConversationProviders]=useState<string[]>([]);
 const [tradeVolume,setTradeVolume]=useState('0.01');
 const [tradeEntry,setTradeEntry]=useState('');
 const [tradeTp,setTradeTp]=useState('');
 const [tradeSl,setTradeSl]=useState('');
 const [tradeSubmitting,setTradeSubmitting]=useState(false);
 const [tradeDismissedConsensusId,setTradeDismissedConsensusId]=useState<string|null>(null);
 const [operationTick,setOperationTick]=useState(Date.now());
 const [operations,setOperations]=useState<OperationRecord[]>([]);
 const [operationsOpen,setOperationsOpen]=useState(false);
 const [statsOpen,setStatsOpen]=useState(false);
 const [historyVisibleCount,setHistoryVisibleCount]=useState(50);
 const [realizedPnl,setRealizedPnl]=useState<number|null>(null);
 const [pnlLoading,setPnlLoading]=useState(false);
 const historyScrollRef=useRef<ScrollView|null>(null);
 const [operationPairFilter,setOperationPairFilter]=useState<string|null>(null);
 const [operationTfFilter,setOperationTfFilter]=useState<string|null>(null);
 const tradeSubmittingRef=useRef(false);
 const autoTradingEnabledRef=useRef(autoTradingEnabled);
 useEffect(()=>{autoTradingEnabledRef.current=autoTradingEnabled;},[autoTradingEnabled]);
 const autoExecutionQueueRef=useRef<Promise<void>>(Promise.resolve());
 const autoExecutionIdsRef=useRef<Set<string>>(new Set());
 const analysisRunRef=useRef(0);
 const analysisQuestionRef=useRef('');

 useEffect(()=>{Promise.all([AsyncStorage.getItem('tinchodoko.ai.neural.instructions'),AsyncStorage.getItem('tinchodoko.ai.neural.activeProviders'),AsyncStorage.getItem(HISTORY_KEY),AsyncStorage.getItem(LOG_KEY),AsyncStorage.getItem(UI_STATE_KEY),AsyncStorage.getItem(OPERATIONS_KEY)]).then(([i,a,h,l,u,o])=>{
   if(i){
    const currentProfile=DEFAULT_INSTRUCTIONS.slice(DEFAULT_INSTRUCTIONS.indexOf('ANALYSIS PROFILE:'));
    const hasProfile=i.includes('This is the PROFILE OF ANALYSIS')&&i.includes('Current profile: MODERATE.');
    const hasIndicators=i.includes('The available indicator set is:')&&i.includes('Z-SCORE');
    setInstructions(hasProfile&&hasIndicators?i:i+'\n\n'+currentProfile);
   }
   if(a){try{const ids=JSON.parse(a);if(Array.isArray(ids))setActiveIds(ids);}catch{}}
   else setActiveIds(providers.filter(p=>p.apiKey&&p.status==='online').map(p=>p.id));
   if(h){try{const x=JSON.parse(h);if(Array.isArray(x))setMessages(x.slice(-200));}catch{}}
   if(l){try{const x=JSON.parse(l);if(Array.isArray(x))setImports(x);}catch{}}
   if(o){try{const x=JSON.parse(o);if(Array.isArray(x))setOperations(x.slice(-500));}catch{}}
   if(u){try{const ui=JSON.parse(u);if(typeof ui.instructionsExpanded==='boolean')setInstructionsExpanded(ui.instructionsExpanded);if(typeof ui.historyExpanded==='boolean')setHistoryExpanded(ui.historyExpanded);if(typeof ui.importsExpanded==='boolean')setImportsExpanded(ui.importsExpanded);}catch{}}
   setUiLoaded(true);
 }).catch(()=>setUiLoaded(true));},[]);
 useEffect(()=>{let cancelled=false;const syncImports=async()=>{try{const raw=await AsyncStorage.getItem(LOG_KEY);if(cancelled)return;const parsed=raw?JSON.parse(raw):[];if(Array.isArray(parsed)){const valid=parsed.filter(x=>x&&typeof x.id==='string');setImports(current=>{const same=current.length===valid.length&&current.every((item,index)=>item.id===valid[index]?.id&&item.at===valid[index]?.at&&item.status===valid[index]?.status);return same?current:valid;});}}catch{}};void syncImports();const timer=setInterval(()=>void syncImports(),1500);return()=>{cancelled=true;clearInterval(timer);};},[]);
 useEffect(()=>{if(!activeIds.length&&providers.length&&messages.length===0){const online=providers.filter(p=>p.apiKey&&p.status==='online').map(p=>p.id);if(online.length)setActiveIds(online);}},[providers,messages.length]);
 useEffect(()=>{if(uiLoaded)AsyncStorage.setItem('tinchodoko.ai.neural.instructions',instructions).catch(()=>{});},[instructions,uiLoaded]);
 useEffect(()=>{if(uiLoaded)AsyncStorage.setItem(UI_STATE_KEY,JSON.stringify({instructionsExpanded,historyExpanded,importsExpanded})).catch(()=>{});},[instructionsExpanded,historyExpanded,importsExpanded,uiLoaded]);
 useEffect(()=>{AsyncStorage.setItem('tinchodoko.ai.neural.activeProviders',JSON.stringify(activeIds)).catch(()=>{});},[activeIds]);
 useEffect(()=>{AsyncStorage.setItem(HISTORY_KEY,JSON.stringify(messages.slice(-200))).catch(()=>{});},[messages]);
 useEffect(()=>{AsyncStorage.setItem(OPERATIONS_KEY,JSON.stringify(operations.slice(-500))).catch(()=>{});},[operations]);

 const effectiveProviders=useMemo(()=>providers.map(p=>({...p,status:runtimeStatus[p.id]??p.status})).sort((a,b)=>providerLabel(a.provider).localeCompare(providerLabel(b.provider))||a.model.localeCompare(b.model)),[providers,runtimeStatus]);
 const activeProviders=effectiveProviders.filter(p=>activeIds.includes(p.id));
 function toggleProvider(id:string){setActiveIds(current=>current.includes(id)?current.filter(x=>x!==id):[...current,id]);}
 function toggleConversationFilter(){setConversationFilterOpen(v=>{const next=!v;if(next)setSuggestionsOpen(false);return next;});}
 function toggleSuggestions(){setSuggestionsMode('manual');setSuggestionsOpen(v=>{const next=!v;if(next){setConversationFilterOpen(false);setImportsExpanded(false);setImportPickerOpen(false);}return next;});}
 function chooseAutomaticQuestion(){setSuggestionsMode('automatic');setSuggestionsOpen(true);setConversationFilterOpen(false);setImportsExpanded(false);setImportPickerOpen(false);}
 function toggleImportedMarket(item:ImportLog){setSelectedImportIds(current=>current.includes(item.id)?current.filter(id=>id!==item.id):[...current,item.id]);}
 function confirmImportedSelection(){const selected=imports.filter(x=>selectedImportIds.includes(x.id));if(!selected.length){Alert.alert('ANÁLISIS','Seleccioná al menos un par/timeframe importado.');return;}setImportSelectionLoading(true);setTimeout(()=>{setAnalysisQueue(selected);setAnalysisImport(selected[0]??null);setSelectedImportIds(selected.map(x=>x.id));setImportPickerOpen(false);setImportSelectionLoading(false);},150);}
 function confirmScheduleSelection(){const selected=imports.filter(x=>x.id&&selectedImportIds.includes(x.id)&&['M1','M5','M15','M30','H1','H4'].includes(x.timeframe));if(!selected.length){Alert.alert('ANÁLISIS AUTOMÁTICO','Seleccioná al menos una importación válida.');return;}setAutoAnalysisSchedules(current=>{const next=[...current];for(const item of selected){if(!next.some(x=>x.importId===item.id&&x.frequency===scheduleFrequency)){const base=TF_MS[item.timeframe as MarketTimeframe];const freq=scheduleFrequency==='6H'?21600000:scheduleFrequency==='12H'?43200000:base;const interval=scheduleFrequency==='CLOSE'?base:lcm(base,freq);const boundary=Math.floor(Date.now()/interval)*interval;next.push({id:'schedule-'+item.id+'-'+scheduleFrequency,importId:item.id,symbol:item.symbol,timeframe:item.timeframe as MarketTimeframe,frequency:scheduleFrequency,enabled:true,lastBoundary:boundary,lastRunAt:0,lastStatus:'PENDIENTE'});}}return next;});setImportPickerOpen(false);setSelectedImportIds([]);}
 function removeAutoSchedule(id:string){setAutoAnalysisSchedules(current=>current.filter(x=>x.id!==id));}
 function toggleAutoAnalysis(){if(autoAnalysisEnabled){setAutoAnalysisEnabled(false);return;}if(!autoAnalysisSchedules.length){Alert.alert('ANÁLISIS AUTOMÁTICO','Primero agregá al menos un par y timeframe importado.');return;}if(!credentials.apiKey||!credentials.secret||!credentials.accountId||!accessPoint){Alert.alert('EXNESS','Conectá Exness antes de activar el análisis automático.');return;}if(!activeProviders.length){Alert.alert('PROVEEDORES','Activá al menos un asistente para ejecutar los consensos.');return;}setAutoAnalysisEnabled(true);}
 function clearImportedMarket(){setAnalysisImport(null);setAnalysisQueue([]);setSelectedImportIds([]);setImportPickerOpen(false);setImportSelectionLoading(false);}
 function toggleImportsHistory(){setImportsExpanded(v=>{const next=!v;if(next){setSuggestionsOpen(false);setConversationFilterOpen(false);}return next;});}
 const availableImportPairs=useMemo(()=>Array.from(new Set(imports.map(x=>x.symbol))),[imports]);
 const availableImportTimeframes=useMemo(()=>Array.from(new Set(imports.map(x=>x.timeframe))),[imports]);
 const formatImportStamp=(at:number)=>{const d=new Date(at);const p=(v:number)=>String(v).padStart(2,'0');return p(d.getDate())+'-'+p(d.getMonth()+1)+'-'+String(d.getFullYear()).slice(-2)+'-'+p(d.getHours());};
 const availableConversationPairs=useMemo(()=>Array.from(new Set(messages.map(x=>{try{const start=x.answer.indexOf('{');const end=x.answer.lastIndexOf('}');if(start>=0&&end>start){const y=JSON.parse(x.answer.slice(start,end+1));return typeof y.pair==='string'&&y.pair?y.pair:null;}return null;}catch{return null;}}).filter((x):x is string=>Boolean(x)))),[messages]);
 const filteredImports=useMemo(()=>imports.filter(x=>(!importPairFilter||x.symbol===importPairFilter)&&(!importTfFilter||x.timeframe===importTfFilter)),[imports,importPairFilter,importTfFilter]);
 const messageSignal=(m:ChatMessage)=>{try{const start=m.answer.indexOf('{');const end=m.answer.lastIndexOf('}');if(start<0||end<start)return null;const y=JSON.parse(m.answer.slice(start,end+1));return ['WAIT','BUY','SELL'].includes(y.signal)?y.signal:null;}catch{return null;}};
 const filteredMessages=useMemo(()=>messages.filter(m=>(!conversationPairFilter||(()=>{try{const start=m.answer.indexOf('{');const end=m.answer.lastIndexOf('}');if(start>=0&&end>start){const y=JSON.parse(m.answer.slice(start,end+1));return y.pair===conversationPairFilter;}}catch{}return false;})())&&(!conversationSignalFilter||messageSignal(m)===conversationSignalFilter)&&(!conversationProviders.length||conversationProviders.includes(m.kind==='operation-ignored'||m.kind==='operation-opened'?m.kind:m.provider))),[messages,conversationPairFilter,conversationSignalFilter,conversationProviders]);
 const toggleConversationProvider=(provider:string)=>setConversationProviders(current=>current.includes(provider)?current.filter(x=>x!==provider):[...current,provider]);
 const displayedMessages=useMemo(()=>filteredMessages.slice(-historyVisibleCount),[filteredMessages,historyVisibleCount]);
 const clearImportFilters=()=>{setImportPairFilter(null);setImportTfFilter(null);};
 const clearConversationFilters=()=>{setConversationPairFilter(null);setConversationSignalFilter(null);setConversationProviders([])};
 const availableOperationPairs=useMemo(()=>Array.from(new Set(operations.map(x=>x.pair))).sort(),[operations]);
 const availableOperationTimeframes=useMemo(()=>Array.from(new Set(operations.map(x=>x.timeframe))).sort(),[operations]);
 const filteredOperations=useMemo(()=>operations.filter(x=>(!operationPairFilter||x.pair===operationPairFilter)&&(!operationTfFilter||x.timeframe===operationTfFilter)),[operations,operationPairFilter,operationTfFilter]);
 function formatDuration(ms:number){const total=Math.max(0,Math.floor(ms/1000));const days=Math.floor(total/86400);const hours=Math.floor((total%86400)/3600);const minutes=Math.floor((total%3600)/60);const seconds=total%60;if(days)return days+'d '+hours+'h';if(hours)return hours+'h '+minutes+'m';if(minutes)return minutes+'m '+seconds+'s';return seconds+'s';}
 function operationDuration(op:OperationRecord){return op.resolvedAt?formatDuration(op.resolvedAt-op.recommendedAt):'PENDIENTE';}
 useEffect(()=>{const timer=setInterval(()=>setOperationTick(Date.now()),1000);return()=>clearInterval(timer);},[]);
 useEffect(()=>{let cancelled=false;AsyncStorage.getItem(AUTO_ANALYSIS_KEY).then(raw=>{if(cancelled)return;try{const saved=JSON.parse(raw??'null');if(Array.isArray(saved?.schedules))setAutoAnalysisSchedules(saved.schedules.filter((x:any)=>x&&typeof x.id==='string'&&typeof x.importId==='string'&&['M1','M5','M15','M30','H1','H4'].includes(x.timeframe)&&['CLOSE','6H','12H'].includes(x.frequency)));setAutoAnalysisEnabled(saved?.enabled===true);setAutoAnalysisQuestionIndex(Number.isInteger(saved?.questionIndex)&&saved.questionIndex>=0&&saved.questionIndex<QUICK_QUESTIONS.length?saved.questionIndex:1);}catch{}setAutoAnalysisLoaded(true);});return()=>{cancelled=true;};},[]);
 useEffect(()=>{if(!autoAnalysisLoaded)return;void AsyncStorage.setItem(AUTO_ANALYSIS_KEY,JSON.stringify({enabled:autoAnalysisEnabled,schedules:autoAnalysisSchedules,questionIndex:autoAnalysisQuestionIndex}));},[autoAnalysisLoaded,autoAnalysisEnabled,autoAnalysisSchedules,autoAnalysisQuestionIndex]);
 useEffect(()=>{const now=Date.now();const expired=operations.filter(op=>op.status==='PENDING'&&op.expiresAt<=now);if(!expired.length)return;setOperations(current=>current.map(op=>op.status==='PENDING'&&op.expiresAt<=now?{...op,status:'IGNORED',statusAt:now,resolvedAt:now}:op));setMessages(current=>[...current,...expired.map(op=>({id:'opmsg-ignored-'+op.id,provider:'TS',model:'TypeScript',question:'',answer:'OPERACION IGNORADA\n'+op.signal+' CONSENSO '+op.consensus+'\\nENTRY - TP - SL '+(op.entry??'—')+' - '+(op.tp??'—')+' - '+(op.sl??'—'),ms:0,at:now,kind:'operation-ignored' as const,operationId:op.id}))]);},[operationTick]);
 async function refreshRealizedPnl(){
   if(pnlLoading)return;
   if(!credentials.apiKey||!credentials.secret||!credentials.accountId||!accessPoint){Alert.alert('PNL EXNESS','Conectá la cuenta Exness para consultar el historial real.');return;}
   setPnlLoading(true);
   try{
     const history=await getTradingHistory(credentials,accessPoint,'all');
     const assistantReferences=new Set(operations.filter(op=>op.status==='OPENED'&&op.exnessReferences?.length).flatMap(op=>op.exnessReferences??[]));
     const relatedOrders=[...history.activeOrders,...history.pastOrders];
     for(const order of relatedOrders){
       const references=exnessDealReferences(order);
       if(references.some(reference=>assistantReferences.has(reference)))references.forEach(reference=>assistantReferences.add(reference));
     }
     const assistantDeals=history.deals.filter(item=>exnessDealReferences(item).some(reference=>assistantReferences.has(reference)));
     const total=assistantDeals.reduce((sum,item)=>{
       const deal=item.deal&&typeof item.deal==='object'?item.deal as Record<string,unknown>:item;
       let amount=0;
       for(const key of ['profit','commission','swap','fee','storage','admin_fee']){
         const raw=deal[key];
         const candidate=raw&&typeof raw==='object'&&'amount' in raw?(raw as Record<string,unknown>).amount:raw;
         const value=typeof candidate==='number'?candidate:typeof candidate==='string'?Number(candidate):NaN;
         if(Number.isFinite(value))amount+=value;
       }
       return sum+amount;
     },0);
     setRealizedPnl(assistantReferences.size?total:null);
   }catch(error){Alert.alert('PNL EXNESS','No se pudo recuperar el PNL realizado: '+(error instanceof Error?error.message:String(error)));}
   finally{setPnlLoading(false);}
 }
 function setOperationOutcome(id:string,outcome:'TP'|'SL'){setOperations(current=>current.map(op=>{if(op.id!==id)return op;if(op.outcome===outcome)return {...op,outcome:undefined,resolvedAt:undefined};return {...op,outcome,resolvedAt:Date.now()};}));}
 function operationAgentsCount(op:OperationRecord){const parts=op.consensus.split('/');return {winners:Number(parts[0])||op.agents.filter(a=>a.signal===op.signal).length,total:Number(parts[1])||op.agents.length};}
 function normalizedTradeVolume(value:string){const clean=value.trim();return /^\d+(?:\.\d+)?$/.test(clean)&&Number(clean)>0?clean:'0.01';}
 function recordRecommendedOperation(consensus:ChatMessage,results:ChatMessage[],importItem:ImportLog){const data=parseStructuredAnswer(consensus.answer,importItem);if(!data||data.signal==='WAIT')return;const agents=results.filter(x=>!x.error).map(x=>{const parsed=parseStructuredAnswer(x.answer,importItem);return parsed?{provider:x.provider,model:x.model,signal:parsed.signal}:null;}).filter((x):x is OperationAgent=>Boolean(x));let consensusText='';try{const raw=JSON.parse(consensus.answer);consensusText=String(raw.consensus||'');}catch{}if(!consensusText)consensusText=agents.filter(x=>x.signal===data.signal).length+'/'+agents.length;const operation:OperationRecord={id:'op-'+consensus.id,pair:data.pair||importItem.symbol,timeframe:importItem.timeframe,signal:data.signal,consensus:consensusText,entry:data.entry,tp:data.tp,sl:data.sl,volume:normalizedTradeVolume(tradeVolume),recommendedAt:consensus.at,status:'PENDING',expiresAt:consensus.at+120000,agents};if(operations.some(item=>item.id===operation.id)||autoExecutionIdsRef.current.has(operation.id))return;setOperations(current=>current.some(item=>item.id===operation.id)?current:[...current,operation]);if(autoTradingEnabled){if(operation.entry==null||operation.tp==null||operation.sl==null){Alert.alert('OPERACION AUTOMATICA','El consenso '+operation.signal+' no contiene ENTRY, TP y SL completos. No se envió ninguna orden.');return;}autoExecutionIdsRef.current.add(operation.id);autoExecutionQueueRef.current=autoExecutionQueueRef.current.then(async()=>{if(!autoTradingEnabledRef.current)return;let waited=0;while(tradeSubmittingRef.current&&waited<30000){await new Promise(resolve=>setTimeout(resolve,300));waited+=300;}if(!autoTradingEnabledRef.current)return;if(tradeSubmittingRef.current)throw new Error('No se pudo iniciar la orden automática porque otra operación sigue en curso.');return confirmOperationLimitOrder(operation,true);}).catch(error=>{Alert.alert('OPERACION AUTOMATICA',error instanceof Error?error.message:String(error));});}}
 const pendingOperations=useMemo(()=>operations.filter(op=>(op.status==='PENDING'&&op.expiresAt>operationTick)||((op.status==='OPENED'||op.status==='SUBMITTED')&&op.autoExecuted)).sort((a,b)=>a.recommendedAt-b.recommendedAt),[operations,operationTick]);
 async function ignoreOperation(op:OperationRecord){if(op.status!=='PENDING')return;const now=Date.now();setOperations(current=>current.map(x=>x.id===op.id?{...x,status:'IGNORED',statusAt:now,resolvedAt:now}:x));const msg={id:'opmsg-ignored-'+op.id,provider:'TS',model:'TypeScript',question:'',answer:'OPERACION IGNORADA\n'+op.signal+' CONSENSO '+op.consensus+'\\nENTRY - TP - SL '+(op.entry??'—')+' - '+(op.tp??'—')+' - '+(op.sl??'—'),ms:0,at:now,kind:'operation-ignored' as const,operationId:op.id};setMessages(current=>current.some(x=>x.id===msg.id)?current:[...current,msg]);}
 async function confirmOperationLimitOrder(op:OperationRecord,automatic=false){
   if(tradeSubmittingRef.current||op.status!=='PENDING')return;
   if(!credentials.apiKey||!credentials.secret||!credentials.accountId||!accessPoint){Alert.alert('CUENTA NO CONECTADA','Primero conectá tu cuenta demo de Exness.');return;}
   if(!op.pair||op.entry==null){Alert.alert('ORDEN LIMIT','El precio de entrada del consenso es obligatorio.');return;}
   const volume=normalizedTradeVolume(op.volume);
   if(Number(volume)<=0){Alert.alert('ORDEN LIMIT','El volumen debe ser mayor que 0.');return;}
   tradeSubmittingRef.current=true;setTradeSubmitting(true);
   let transactionSocket:WebSocket|null=null;
   try{
     const [tick,conditions]=await Promise.all([getCurrentTick(credentials,accessPoint,op.pair),getInstrumentConditions(credentials,accessPoint,op.pair)]);
     if(conditions.trade_mode==='trading_disabled')throw new Error('Exness tiene '+op.pair+' con trading deshabilitado. No se envió la orden. Verificá las condiciones del instrumento o esperá a que vuelva a estar habilitado.');
     if(conditions.trade_mode==='close_only')throw new Error('Exness tiene '+op.pair+' en modo SOLO CIERRE. No se pueden abrir nuevas operaciones.');
     const priceDigits=Number.isInteger(conditions.point_digits)&&Number(conditions.point_digits)>=0&&Number(conditions.point_digits)<=12?Number(conditions.point_digits):Math.max(String(tick.bid).split('.')[1]?.length??0,String(tick.ask).split('.')[1]?.length??0);
     const point=10**(-priceDigits);
     const roundPrice=(value:number)=>Number(value.toFixed(priceDigits));
     let entry=roundPrice(Number(op.entry));
     if(!Number.isFinite(entry)||entry<=0)throw new Error('El ENTRY del consenso no es un precio válido.');
     if(automatic){
       if(op.signal==='BUY'&&tick.ask<=entry)throw new Error('Señal vencida: el precio Ask ya alcanzó o atravesó el ENTRY BUY. Se canceló la apertura automática.');
       if(op.signal==='SELL'&&tick.bid>=entry)throw new Error('Señal vencida: el precio Bid ya alcanzó o atravesó el ENTRY SELL. Se canceló la apertura automática.');
       if(op.signal==='BUY'&&((op.sl!==null&&(op.sl>=entry||op.sl>=tick.bid))||(op.tp!==null&&(op.tp<=entry||op.tp<=tick.bid))))throw new Error('TP/SL BUY inválidos o ya alcanzados respecto del precio actual.');
       if(op.signal==='SELL'&&((op.sl!==null&&(op.sl<=entry||op.sl<=tick.ask))||(op.tp!==null&&(op.tp>=entry||op.tp>=tick.ask))))throw new Error('TP/SL SELL inválidos o ya alcanzados respecto del precio actual.');
     }else{
       if(op.signal==='BUY'&&entry>=tick.ask)entry=roundPrice(tick.ask-point);
       if(op.signal==='SELL'&&entry<=tick.bid)entry=roundPrice(tick.bid+point);
     }
     if(entry<=0)throw new Error('No se pudo ajustar el ENTRY a una cotización válida de Exness.');
     const stopLoss=op.sl==null?undefined:roundPrice(Number(op.sl)).toFixed(priceDigits);
     const takeProfit=op.tp==null?undefined:roundPrice(Number(op.tp)).toFixed(priceDigits);
     if(automatic){
       if(stopLoss!==undefined&&(!Number.isFinite(Number(stopLoss))||Number(stopLoss)<=0))throw new Error('STOP LOSS inválido después de ajustar la precisión de '+op.pair+'.');
       if(takeProfit!==undefined&&(!Number.isFinite(Number(takeProfit))||Number(takeProfit)<=0))throw new Error('TAKE PROFIT inválido después de ajustar la precisión de '+op.pair+'.');
       if(op.signal==='BUY'&&((stopLoss!==undefined&&Number(stopLoss)>=entry)||(takeProfit!==undefined&&Number(takeProfit)<=entry)))throw new Error('Niveles BUY inválidos para '+op.pair+' después de redondear a '+priceDigits+' decimales.');
       if(op.signal==='SELL'&&((stopLoss!==undefined&&Number(stopLoss)<=entry)||(takeProfit!==undefined&&Number(takeProfit)>=entry)))throw new Error('Niveles SELL inválidos para '+op.pair+' después de redondear a '+priceDigits+' decimales.');
     }
     const bufferedTransactions:ExnessTransactionEvent[]=[];
     let expectedOperationId='';
     let resolveTransaction:((event:ExnessTransactionEvent|null)=>void)|null=null;
     try{
       transactionSocket=await openExnessTransactionStream(credentials,accessPoint,event=>{
         if(!event.operation_id)return;
         if(expectedOperationId&&event.operation_id===expectedOperationId&&resolveTransaction){resolveTransaction(event);resolveTransaction=null;}
         else bufferedTransactions.push(event);
       });
     }catch(error){if(automatic)throw new Error('No se pudo verificar el canal de transacciones de Exness. No se envió la orden automática. '+(error instanceof Error?error.message:String(error)));}
     const orderResult=await placeLimitOrder(credentials,accessPoint,{instrument:op.pair,direction:op.signal==='BUY'?'buy':'sell',volume,price:String(entry),stopLoss,takeProfit});
     expectedOperationId=typeof orderResult.operation_id==='string'?orderResult.operation_id:'';
     let transactionEvent=bufferedTransactions.find(event=>!!expectedOperationId&&event.operation_id===expectedOperationId)??null;
     if(!transactionEvent&&expectedOperationId&&transactionSocket){
       transactionEvent=await new Promise<ExnessTransactionEvent|null>(resolve=>{
         const timeout=setTimeout(()=>{resolveTransaction=null;resolve(null);},10000);
         resolveTransaction=event=>{clearTimeout(timeout);resolve(event);};
       });
     }
     if(transactionSocket){try{transactionSocket.close();}catch{}transactionSocket=null;}
     const operationStatus=!transactionEvent&&expectedOperationId?await getTradingOperationStatus(credentials,accessPoint,expectedOperationId).catch(()=>null):null;
     if(transactionEvent&&(transactionEvent.status==='rejected'||transactionEvent.status==='failed'))throw new Error(transactionEvent.error_message||'Exness rechazó la operación.');
     if(operationStatus&&(operationStatus.status==='rejected'||operationStatus.status==='failed'))throw new Error(operationStatus.error_message||'Exness rechazó la operación.');
     const confirmed=transactionEvent?.status==='success'||operationStatus?.status==='confirmed';
     const submitted=automatic&&!confirmed;
     const exnessReferences=transactionEvent?.status==='success'?collectExnessReferences(transactionEvent).filter(reference=>reference!==expectedOperationId):operationStatus?.status==='confirmed'&&expectedOperationId?[expectedOperationId]:[];
     const now=Date.now();setOperations(current=>current.map(x=>x.id===op.id?{...x,status:submitted?'SUBMITTED':'OPENED',statusAt:now,resolvedAt:submitted?undefined:now,autoExecuted:automatic,exnessOperationId:expectedOperationId||undefined,exnessReferences}:x));
     const notice=submitted?'ORDEN ENVIADA · EXNESS AÚN NO CONFIRMA EL RESULTADO':'OPERACION ABIERTA\n'+op.signal+' CONSENSO '+op.consensus+'\\nENTRY - TP - SL '+entry+' - '+(op.tp??'—')+' - '+(op.sl??'—');
     const msg={id:'opmsg-opened-'+op.id,provider:'TS',model:'TypeScript',question:'',answer:notice,ms:0,at:now,kind:'operation-opened' as const,operationId:op.id};setMessages(current=>current.some(x=>x.id===msg.id)?current:[...current,msg]);
   }catch(error){Alert.alert('ORDEN RECHAZADA',error instanceof Error?error.message:String(error));}
   finally{if(transactionSocket){try{transactionSocket.close();}catch{}}tradeSubmittingRef.current=false;setTradeSubmitting(false);}
 }

 async function marketContext(chosen:ImportLog,liveTick?:ExnessTick|null):Promise<string>{
   if(!chosen)return '';
   let indicatorRows:any[]=[];let configuration:any=null;
   try{
     const raw=await AsyncStorage.getItem('tinchodoko.market.indicators.'+accountId+'.'+chosen.symbol+'.'+chosen.timeframe+'.'+chosen.id+'.v1');
     const data=raw?JSON.parse(raw):null;
     indicatorRows=Array.isArray(data?.rows)?data.rows.slice(-8):[];
     configuration=data?.configuration??null;
   }catch{}
   const compactRows=indicatorRows.map((r:any)=>({
     time:r.time??r.timestamp??r.date,
     open:r.open,high:r.high,low:r.low,close:r.close,volume:r.volume,
     vol:r.volume,
     ema20:r.ema20,ema50:r.ema50,rsi14:r.rsi14,adx14:r.adx14,macd:r.macd,macdSignal:r.macdSignal,macdHistogram:r.macdHistogram,bollingerUpper:r.bollingerUpper,bollingerMiddle:r.bollingerMiddle,bollingerLower:r.bollingerLower,bollingerWidth:r.bollingerWidth,zScore:r.zScore,atr14:r.atr14
   }));
   return `\\n\\nSELECTED MARKET DATA (${chosen.symbol} ${chosen.timeframe}):\\n${JSON.stringify({
     symbol:chosen.symbol,timeframe:chosen.timeframe,candles:chosen.received,
     firstCandle:chosen.firstCandle,lastCandle:chosen.lastCandle,gaps:chosen.gapCount,missing:chosen.missingCandles,
     indicatorConfiguration:configuration,latestIndicatorRows:compactRows,
     liveQuote:liveTick?{bid:liveTick.bid,ask:liveTick.ask,spread:liveTick.ask-liveTick.bid,at:liveTick.at.toISOString(),ageMs:Math.max(0,Date.now()-liveTick.at.getTime())}:null
   })}`;
 }

 function parseStructuredAnswer(answer:string,importItem?:ImportLog){try{const start=answer.indexOf('{');const end=answer.lastIndexOf('}');if(start<0||end<start)return null;const x=JSON.parse(answer.slice(start,end+1));if(!['BUY','SELL','WAIT'].includes(x.signal))return null;return {pair:String(x.pair||importItem?.symbol||analysisImport?.symbol||''),signal:x.signal as 'BUY'|'SELL'|'WAIT',reason:String(x.reason||''),entry:typeof x.entry==='number'?x.entry:null,tp:typeof x.tp==='number'?x.tp:null,sl:typeof x.sl==='number'?x.sl:null};}catch{return null;}}
 function buildConsensus(results:ChatMessage[],q:string,importItem:ImportLog){const parsed=results.filter(x=>!x.error).map(x=>parseStructuredAnswer(x.answer,importItem)).filter(Boolean) as Array<{pair:string;signal:'BUY'|'SELL'|'WAIT';reason:string;entry:number|null;tp:number|null;sl:number|null}>;if(!parsed.length)return {id:'consensus-'+Date.now(),provider:'TS',model:'TypeScript',question:q,answer:JSON.stringify({pair:importItem.symbol,signal:'WAIT',reason:'No valid structured AI responses were available for consensus.',entry:null,tp:null,sl:null,consensus:'0/0'},null,2),ms:0,at:Date.now(),kind:'consensus' as const};const counts={BUY:0,SELL:0,WAIT:0};parsed.forEach(x=>counts[x.signal]++);const signal=(Object.entries(counts).sort((a,b)=>b[1]-a[1])[0][0]) as 'BUY'|'SELL'|'WAIT';const same=parsed.filter(x=>x.signal===signal);const score=same.length+'/'+parsed.length;const numeric=(field:'entry'|'tp'|'sl')=>{const vals=same.map(x=>x[field]).filter((v):v is number=>typeof v==='number'&&Number.isFinite(v));return vals.length?Number((vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(6)):null;};const reason=(signal==='WAIT'?'Consensus WAIT: ':'Consensus '+signal+': ')+(same[0]?.reason??'No clear confirmation.');const payload={pair:parsed[0].pair||importItem.symbol||'UNKNOWN',signal,reason:reason.slice(0,300),entry:signal==='WAIT'?null:numeric('entry'),tp:signal==='WAIT'?null:numeric('tp'),sl:signal==='WAIT'?null:numeric('sl'),consensus:score};return {id:'consensus-'+Date.now(),provider:'TS',model:'TypeScript',question:q,answer:JSON.stringify(payload,null,2),ms:0,at:Date.now(),kind:'consensus' as const};}
 function importDiagnostics(candles:any[],requested:number,timeframe:string){
   const interval=({M1:60000,M5:300000,M15:900000,M30:1800000,H1:3600000,H4:14400000} as Record<string,number>)[timeframe]??60000;
   const times=candles.map(c=>Date.parse(c.time)).filter(Number.isFinite).sort((a,b)=>a-b);
   const first=times[0],last=times[times.length-1];let gapCount=0,weekendGapCount=0,weekendGapMs=0;
   for(let i=1;i<times.length;i++){const gap=times[i]-times[i-1];if(gap>interval*1.5){gapCount++;const before=new Date(times[i-1]).getUTCDay();const after=new Date(times[i]).getUTCDay();if((before===5||before===6)&&(after===0||after===1)){weekendGapCount++;weekendGapMs+=gap-interval;}}}
   return {firstCandle:first?new Date(first).toISOString():undefined,lastCandle:last?new Date(last).toISOString():undefined,observedSpanMs:first&&last?Math.max(0,last-first):undefined,expectedSpanMs:Math.max(0,requested-1)*interval,gapCount,weekendGapCount,weekendGapHours:weekendGapMs/3600000,missingCandles:Math.max(0,requested-candles.length)};
 }
 async function refreshImportForAnalysis(item:ImportLog):Promise<ImportLog>{
   const tf=item.timeframe as MarketTimeframe;
   const interval=TF_MS[tf];
   const downloaded=await getMarketCandles(credentials,accessPoint,item.symbol,tf,Math.min(10000,item.requested+3));
   const cutoff=Date.now()-2500;
   const closed=downloaded.filter(candle=>{const opened=Date.parse(candle.time);return Number.isFinite(opened)&&opened+interval<=cutoff;}).slice(-item.requested);
   if(closed.length<Math.min(200,item.requested))throw new Error(item.symbol+' '+item.timeframe+': no hay suficientes velas cerradas y recientes para analizar.');
   const now=Date.now();
   const diagnostics=importDiagnostics(closed,item.requested,item.timeframe);
   const updated:ImportLog={...item,received:closed.length,at:now,status:closed.length===item.requested?'OK':'PARCIAL',...diagnostics,message:closed.length===item.requested?undefined:'Se analizaron '+closed.length+' velas cerradas de '+item.requested+'.'};
   await AsyncStorage.setItem('tinchodoko.market.candles.'+accountId+'.'+item.symbol+'.'+item.timeframe+'.'+item.id+'.v1',JSON.stringify({id:item.id,symbol:item.symbol,timeframe:item.timeframe,requested:item.requested,received:closed.length,importedAt:now,candles:closed}));
   const indicatorKey='tinchodoko.market.indicators.'+accountId+'.'+item.symbol+'.'+item.timeframe+'.'+item.id+'.v1';
   let config=DEFAULT_INDICATOR_CONFIG;
   try{const raw=await AsyncStorage.getItem(indicatorKey);if(raw){const saved=JSON.parse(raw);if(saved?.configuration)config=saved.configuration;}}catch{}
   const rows=calculateIndicatorSeries(closed,config);
   await AsyncStorage.setItem(indicatorKey,JSON.stringify({version:2,symbol:item.symbol,timeframe:item.timeframe,sourceCandleCount:closed.length,generatedAt:now,configuration:config,rows}));
   setImports(current=>current.map(x=>x.id===item.id?updated:x));
   return updated;
 }
 async function refreshImport(item:ImportLog){
   if(refreshingImports[item.id]==='loading')return;
   if(!credentials.apiKey||!credentials.secret||!credentials.accountId||!accessPoint){Alert.alert('ACTUALIZAR IMPORTACIÓN','La cuenta de Exness todavía no está conectada.');return;}
   setRefreshingImports(s=>({...s,[item.id]:'loading'}));
   try{
     const candles=await getMarketCandles(credentials,accessPoint,item.symbol,item.timeframe as MarketTimeframe,item.requested);
     const now=Date.now();const status=candles.length===item.requested?'OK':'PARCIAL';
     const diagnostics=importDiagnostics(candles,item.requested,item.timeframe);
     await AsyncStorage.setItem('tinchodoko.market.candles.'+accountId+'.'+item.symbol+'.'+item.timeframe+'.'+item.id+'.v1',JSON.stringify({id:item.id,symbol:item.symbol,timeframe:item.timeframe,requested:item.requested,received:candles.length,importedAt:now,candles}));
     const indicatorKey='tinchodoko.market.indicators.'+accountId+'.'+item.symbol+'.'+item.timeframe+'.'+item.id+'.v1';
     const existing=await AsyncStorage.getItem(indicatorKey);
     if(existing){try{const saved=JSON.parse(existing);const rows=calculateIndicatorSeries(candles,saved?.configuration);await AsyncStorage.setItem(indicatorKey,JSON.stringify({...saved,sourceCandleCount:candles.length,generatedAt:now,rows}));}catch{}}
     const updated={...item,received:candles.length,at:now,status,...diagnostics,message:candles.length===item.requested?undefined:'Exness devolvió '+candles.length+' de '+item.requested+' velas.'};
     const next=imports.map(x=>x.id===item.id?updated:x);setImports(next);await AsyncStorage.setItem(LOG_KEY,JSON.stringify(next));
     setRefreshingImports(s=>({...s,[item.id]:'success'}));setTimeout(()=>setRefreshingImports(s=>{const n={...s};delete n[item.id];return n;}),2500);
   }catch(error){setRefreshingImports(s=>({...s,[item.id]:'error'}));Alert.alert('ACTUALIZACIÓN FALLIDA',error instanceof Error?error.message:String(error));setTimeout(()=>setRefreshingImports(s=>{const n={...s};delete n[item.id];return n;}),2500);}
 }
 async function copyText(text:string){try{await Clipboard.setStringAsync(text);Alert.alert('COPIADO','El mensaje fue copiado al portapapeles.');}catch{Alert.alert('ERROR','No se pudo copiar el mensaje.');}}
 async function clearChat(){if(!messages.length)return;Alert.alert('BORRAR HISTORIAL','¿Desea eliminar todo el historial de conversación?', [{text:'CANCELAR',style:'cancel'},{text:'BORRAR',style:'destructive',onPress:()=>setMessages([])}]);}
 async function saveChat(){if(!messages.length){Alert.alert('HISTORIAL','No hay mensajes para guardar.');return;}try{const payload=JSON.stringify({exportedAt:new Date().toISOString(),messages},null,2);const filename='tinchodoko-neural-chat-'+Date.now()+'.json';let directoryUri=await AsyncStorage.getItem('tinchodoko.ai.neural.export.directory.v1');const saveInDirectory=async(uri:string)=>{const fileUri=await FileSystem.StorageAccessFramework.createFileAsync(uri,filename,'application/json');await FileSystem.writeAsStringAsync(fileUri,payload,{encoding:FileSystem.EncodingType.UTF8});const saved=await FileSystem.readAsStringAsync(fileUri,{encoding:FileSystem.EncodingType.UTF8});if(saved!==payload)throw new Error('La verificación del archivo no coincide con el contenido exportado.');const entries=await FileSystem.StorageAccessFramework.readDirectoryAsync(uri);if(!entries.some(entry=>entry.includes(filename)))throw new Error('El archivo no aparece dentro de la carpeta seleccionada.');return fileUri;};if(directoryUri){try{await saveInDirectory(directoryUri);Alert.alert('CHAT GUARDADO','El historial fue guardado y verificado correctamente en la carpeta seleccionada.\\n\\n'+filename);return;}catch{await AsyncStorage.removeItem('tinchodoko.ai.neural.export.directory.v1');directoryUri=null;}}const permission=await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();if(!permission.granted)return;directoryUri=permission.directoryUri;if(!directoryUri)throw new Error('No se pudo obtener la carpeta seleccionada.');await saveInDirectory(directoryUri);await AsyncStorage.setItem('tinchodoko.ai.neural.export.directory.v1',directoryUri);Alert.alert('CHAT GUARDADO','El historial fue guardado y verificado correctamente en la carpeta seleccionada.\\n\\n'+filename);}catch(error){Alert.alert('ERROR','No se pudo guardar el historial. '+(error instanceof Error?error.message:'Error de almacenamiento'));}}
 async function copyGroup(questionText:string){
   const group=messages.filter(m=>m.question===questionText);
   if(!group.length)return;
   const text=[`Tinchodoko · ${safeDate(group[0].at)}`,`\\nPregunta\\n${questionText}`,...group.map(m=>`\\n\\n--- ${m.provider} · ${m.model} · ${safeDate(m.at)} ---\\nResponse time: ${m.ms} ms (${(m.ms/1000).toFixed(2)} s)\\n\\n${m.answer}`)].join('');
   await copyText(text);
 }

 async function ask(scheduledItem?:ImportLog,scheduledQuestionIndex=autoAnalysisQuestionIndex){
   const q=scheduledItem?QUICK_QUESTIONS[scheduledQuestionIndex]??QUICK_QUESTIONS[1]:question.trim();if((!scheduledItem&&!q)||busy)return;
   if(isImportQuestion(q)){setQuestion('');setMessages(current=>[...current,{id:'q-'+Date.now(),provider:'TS',model:'TypeScript',question:q,answer:buildImportAnswer(imports),ms:0,at:Date.now()}]);return;}
   const queue=scheduledItem?[scheduledItem]:(analysisQueue.length?analysisQueue:(analysisImport?[analysisImport]:[]));
   if(!queue.length){Alert.alert('ANÁLISIS','Seleccioná uno o varios pares/timeframes importados.');return;}
   if(!activeProviders.length){Alert.alert('PROVEEDORES','No hay proveedores activos para consultar.');return;}
   const runId=analysisRunRef.current+1;analysisRunRef.current=runId;analysisQuestionRef.current=q;
   if(!scheduledItem)setQuestion('');setBusy(true);
   try{for(let queueIndex=0;queueIndex<queue.length;queueIndex++){
     if(analysisRunRef.current!==runId)break;
     let importItem=await refreshImportForAnalysis(queue[queueIndex]);
     const liveTick:ExnessTick=await getCurrentTick(credentials,accessPoint,importItem.symbol);
     if(Date.now()-liveTick.at.getTime()>15000)throw new Error(importItem.symbol+': la cotización recibida está desactualizada.');
     if(!(liveTick.bid>0&&liveTick.ask>=liveTick.bid))throw new Error(importItem.symbol+': cotización Bid/Ask inválida.');
     const market=await marketContext(importItem,liveTick);
     if(analysisRunRef.current!==runId)break;
     const prompt='SYSTEM INSTRUCTIONS:\\n'+instructions+'\\n\\nUSER QUESTION:\\n'+q+market+'\\n\\nFollow the system instructions exactly. Analyze ONLY the selected imported market data for '+importItem.symbol+' '+importItem.timeframe+'. Use only fully closed candles. Treat the supplied Bid/Ask as the latest executable quote, distinguish BUY at Ask from SELL at Bid, and do not propose an ENTRY that has already been crossed. Do not mix this analysis with another pair or timeframe. Do not invent market data that is not included in the selected data.';
     const started=Date.now();
     const results=await Promise.all(activeProviders.map(async provider=>{const t0=Date.now();setRuntimeStatus(st=>({...st,[provider.id]:'connecting'}));try{const answer=await runner(provider,prompt);const ms=Date.now()-t0;setRuntimeStatus(st=>({...st,[provider.id]:'online'}));return{id:provider.id+'-'+Date.now()+'-'+Math.random(),provider:providerLabel(provider.provider),model:provider.model,question:q,answer,ms,error:false,at:started};}catch(error){const ms=Date.now()-t0;setRuntimeStatus(st=>({...st,[provider.id]:'error'}));return{id:provider.id+'-'+Date.now()+'-'+Math.random(),provider:providerLabel(provider.provider),model:provider.model,question:q,answer:error instanceof Error?error.message:String(error),ms,error:true,at:started};}}));
     if(analysisRunRef.current!==runId)break;
     const consensus=buildConsensus(results,q,importItem);recordRecommendedOperation(consensus,results,importItem);setMessages(current=>[...current,...results,consensus]);
     if(queueIndex<queue.length-1)await new Promise(resolve=>setTimeout(resolve,5000));
   }}catch(error){if(scheduledItem)throw error;Alert.alert('ANÁLISIS',error instanceof Error?error.message:String(error));}finally{if(analysisRunRef.current===runId){analysisQuestionRef.current='';setBusy(false);}}
 }
 async function cancelCurrentAnalysis(){
   if(!busy)return;
   analysisRunRef.current+=1;
   const cancelledQuestion=analysisQuestionRef.current;
   analysisQuestionRef.current='';
   setBusy(false);
   setMessages(current=>[...current.filter(m=>m.question!==cancelledQuestion),{id:'analysis-cancelled-'+Date.now(),provider:'TS',model:'TypeScript',question:'',answer:analysisQueue.length+' pares a analizar · ANÁLISIS CANCELADO',ms:0,at:Date.now(),kind:'ai'}]);
 }

 useEffect(()=>{
   if(!autoAnalysisLoaded||!autoAnalysisEnabled||!appIsActive||!accessPoint||!credentials.apiKey||!credentials.secret||!credentials.accountId||!activeProviders.length||busy||autoAnalysisRunningRef.current)return;
   const check=async()=>{
     if(autoAnalysisRunningRef.current||!appIsActive||busy)return;
     const now=Date.now();
     const due=autoAnalysisSchedules.map(schedule=>{
       const interval=scheduleIntervalMs(schedule);
       const boundary=Math.floor(now/interval)*interval;
       return {schedule,boundary,dueAt:boundary+5000};
     }).filter(item=>item.schedule.enabled&&item.dueAt<=now&&item.boundary>item.schedule.lastBoundary);
     if(!due.length)return;
     autoAnalysisRunningRef.current=true;setAutoAnalysisRunning(true);
     try{
       for(const item of due){
         if(!autoAnalysisEnabledRef.current||!appIsActiveRef.current)break;
         const latest=imports.find(x=>x.id===item.schedule.importId);
         setAutoAnalysisSchedules(current=>current.map(x=>x.id===item.schedule.id?{...x,lastBoundary:item.boundary,lastStatus:'ANALIZANDO'}:x));
         if(!latest){setAutoAnalysisSchedules(current=>current.map(x=>x.id===item.schedule.id?{...x,lastRunAt:Date.now(),lastStatus:'ERROR · IMPORTACIÓN NO DISPONIBLE'}:x));continue;}
         try{
           await ask(latest,autoAnalysisQuestionIndex);
           setAutoAnalysisSchedules(current=>current.map(x=>x.id===item.schedule.id?{...x,lastRunAt:Date.now(),lastStatus:'COMPLETADO'}:x));
         }catch(error){
           setAutoAnalysisSchedules(current=>current.map(x=>x.id===item.schedule.id?{...x,lastRunAt:Date.now(),lastStatus:'ERROR · '+(error instanceof Error?error.message:'Fallo de análisis').slice(0,90)}:x));
         }
       }
     }finally{autoAnalysisRunningRef.current=false;setAutoAnalysisRunning(false);}
   };
   const timer=setInterval(()=>{void check();},2000);
   void check();
   return()=>clearInterval(timer);
 },[autoAnalysisLoaded,autoAnalysisEnabled,autoAnalysisQuestionIndex,appIsActive,accessPoint,credentials.apiKey,credentials.secret,credentials.accountId,activeProviders.length,busy,autoAnalysisRunning,autoAnalysisSchedules,imports]);

 return <><ScrollView contentContainerStyle={n.content} onScrollBeginDrag={()=>{if(importPickerOpen)setImportPickerOpen(false);}}>
   <View style={n.neuralHeader}>
    <View style={n.titleRow}><Image source={require('../assets/neurona.png')} style={n.neuronLogo} resizeMode="contain"/><Text style={n.title}>ANÁLISIS DE ASISTENTES</Text></View>
    <View style={n.headerActions}><Pressable onPress={onOpenProviderSettings} style={n.headerButton}><Text style={n.headerIcon}>⚙</Text></Pressable></View>
   </View>

   <View style={n.panel}><View style={n.panelHeader}><Pressable onPress={()=>setInstructionsExpanded(v=>!v)} style={n.panelHeaderToggle}><Text style={n.arrow}>{instructionsExpanded?'▲':'▼'}</Text><Text style={n.panelTitle}>INSTRUCCIONES</Text></Pressable><Pressable onPress={()=>{setInstructionsDraft(instructions);setInstructionsEditorOpen(true);}} style={n.editInstructionsButton}><Text style={n.editInstructionsIcon}>✎</Text></Pressable></View>{instructionsExpanded&&<Text style={n.instructionsReadOnly}>{instructions}</Text>}</View>

   <View style={n.panel}>
    <View style={n.panelHeader}><Pressable onPress={()=>{setHistoryExpanded(v=>!v);setConversationFilterOpen(false);setSuggestionsOpen(false);setImportsExpanded(false);}} style={n.panelHeaderToggle}><Text style={n.arrow}>{historyExpanded?'▲':'▼'}</Text><Text style={n.panelTitle}>HISTORIAL DE CONVERSACIÓN</Text><Text style={n.historyCount}>{messages.length}</Text></Pressable><View style={n.historyActions}><Pressable onPress={toggleConversationFilter} style={n.historyIconButton}><Text style={n.historyIcon}>⌕</Text></Pressable><Pressable onPress={()=>void clearChat()} style={n.historyIconButton}><Text style={n.historyIcon}>⌫</Text></Pressable><Pressable onPress={()=>void saveChat()} style={n.historyIconButton}><Text style={n.historyIcon}>⇩</Text></Pressable><Pressable onPress={()=>setHistoryFullscreen(true)} style={n.historyIconButton}><Text style={n.historyIcon}>⛶</Text></Pressable></View></View>
    {historyExpanded&&conversationFilterOpen&&<View style={n.filterPanel}>
      <Text style={n.filterTitle}>FILTRO DE CONVERSACIÓN</Text>
      <Text style={n.filterSection}>PARES</Text>
      <View style={n.filterRow}>{availableConversationPairs.map(pair=><Pressable key={pair} onPress={()=>setConversationPairFilter(current=>current===pair?null:pair)} style={[n.filterChip,conversationPairFilter===pair&&n.filterChipActive]}><Text style={[n.filterChipText,conversationPairFilter===pair&&n.filterChipTextActive]}>{pair}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>SIGNAL</Text>
      <View style={n.filterRow}>{[['WAIT','WAIT'],['BUY','BUY'],['SELL','SELL']].map(([label,value])=><Pressable key={value} onPress={()=>setConversationSignalFilter(current=>current===value?null:value as any)} style={[n.filterChip,n.filterChipSignal,conversationSignalFilter===value&&n.filterChipActive]}><Text style={[n.filterChipText,n.filterChipSignalText,conversationSignalFilter===value&&n.filterChipTextActive]}>{label}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>PROVEEDORES</Text>
      <View style={n.filterRow}>{(['GROQ','GEMINI','NVIDIA','CLOUDFLARE','OPENROUTER','TS'] as string[]).map(provider=><Pressable key={provider} onPress={()=>toggleConversationProvider(provider)} style={[n.filterChip,n.filterChipProvider,conversationProviders.includes(provider)&&n.filterChipActive]}>{provider!=='TS'&&<Image source={providerAsset(provider.toLowerCase() as AiProvider)} style={n.filterProviderIcon} resizeMode="contain" />}<Text style={[n.filterChipText,conversationProviders.includes(provider)&&n.filterChipTextActive]}>{provider==='GROQ'?'G':provider==='GEMINI'?'G':provider==='NVIDIA'?'N':provider==='CLOUDFLARE'?'C':provider==='OPENROUTER'?'O':'TS'}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>OPERACIONES</Text>
      <View style={n.filterRow}><Pressable onPress={()=>toggleConversationProvider('operation-ignored')} style={[n.filterChip,conversationProviders.includes('operation-ignored')&&n.filterChipActive]}><Text style={[n.filterChipText,conversationProviders.includes('operation-ignored')&&n.filterChipTextActive]}>IGNORADAS</Text></Pressable><Pressable onPress={()=>toggleConversationProvider('operation-opened')} style={[n.filterChip,conversationProviders.includes('operation-opened')&&n.filterChipActive]}><Text style={[n.filterChipText,conversationProviders.includes('operation-opened')&&n.filterChipTextActive]}>ABIERTAS</Text></Pressable></View>
      <Pressable onPress={clearConversationFilters} style={n.clearFilterButton}><Text style={n.clearFilterText}>ELIMINAR TODOS LOS FILTROS</Text></Pressable>
    </View>}
    {historyExpanded&&filteredMessages.length>historyVisibleCount&&<Pressable onPress={()=>setHistoryVisibleCount(v=>Math.min(filteredMessages.length,v+50))} style={n.copyAllButton}><Text style={n.copyAllText}>CARGAR MENSAJES ANTERIORES ({filteredMessages.length-historyVisibleCount})</Text></Pressable>}
    {historyExpanded&&(displayedMessages.length===0?<Text style={n.empty}>No hay conversaciones que coincidan con los filtros.</Text>:displayedMessages.map(m=>{const signal=m.kind==='consensus'?'CONSENSUS':messageSignal(m);if(m.kind==='operation-ignored'||m.kind==='operation-opened')return <View key={m.id} style={[n.message,m.kind==='operation-opened'?n.messageOperationOpened:n.messageOperationIgnored]}><View style={n.messageHead}><Text style={n.providerName}>TS</Text><Text style={n.latency}>{safeDate(m.at)}</Text></View><Text style={n.operationNotice}>{m.answer}</Text></View>;return <View key={m.id} style={[n.message,m.error&&n.messageError,signal==='BUY'&&n.messageBuy,signal==='SELL'&&n.messageSell,signal==='WAIT'&&n.messageWait,signal==='CONSENSUS'&&n.messageConsensus]}>
      <View style={n.messageHead}><Text style={n.providerName}>{m.provider}</Text><Text style={n.latency}>{m.ms} ms · {(m.ms/1000).toFixed(2)} s</Text></View>
      <View style={n.chatBubble}><View style={n.bubbleHead}><Text style={n.bubbleLabel}>Tinchodoko · {safeDate(m.at)}</Text><Pressable onPress={()=>void copyText(`Tinchodoko · ${safeDate(m.at)}\\n\\nPregunta\\n${m.question}`)}><Text style={n.clip}>⌇</Text></Pressable></View><Text style={n.question}>{m.question}</Text></View>
      <View style={[n.chatBubble,n.answerBubble]}><View style={n.bubbleHead}><Text style={n.bubbleLabel}>{m.provider} · {m.model} · {safeDate(m.at)}</Text><Pressable onPress={()=>void copyText(`${m.provider} · ${m.model} · ${safeDate(m.at)}\\n\\nResponse time: ${m.ms} ms (${(m.ms/1000).toFixed(2)} s)\\n\\n${m.answer}`)}><Text style={n.clip}>⌇</Text></Pressable></View><Text style={n.answer}>{m.answer}</Text></View>
     </View>}))}
    {historyExpanded&&messages.length>0&&<Pressable onPress={()=>void copyGroup(messages[messages.length-1].question)} style={n.copyAllButton}><Text style={n.copyAllIcon}>⌇</Text><Text style={n.copyAllText}>COPIAR RESPUESTAS DE LA ÚLTIMA CONSULTA</Text></Pressable>}
    {pendingOperations.map(op=>{const c=operationAgentsCount(op);return <View key={op.id} style={[n.tradeCard,op.signal==='BUY'?n.tradeCardBuy:n.tradeCardSell]}><View style={n.tradeHeader}><Text style={[n.tradeTitle,op.signal==='BUY'?n.tradeTitleBuy:n.tradeTitleSell]}>{op.status==='SUBMITTED'?'ORDEN ENVIADA · EN PROCESO':op.autoExecuted?'OPERACION CONFIRMADA':'CUADRO DE OPERACION '+op.signal}</Text><Text style={n.tradePair}>{op.pair} · {op.timeframe}</Text></View><View style={n.confidenceRow}><Text style={n.confidenceLabel}>TS CONSENSO {op.signal}</Text><Text style={n.confidenceValue}>{c.winners}/{c.total}</Text></View><View style={n.tradeFields}><View style={n.tradeField}><Text style={n.tradeLabel}>ENTRY</Text><Text style={n.tradeValue}>{op.entry??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>TP</Text><Text style={n.tradeTpValue}>{op.tp??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>SL</Text><Text style={n.tradeSlValue}>{op.sl??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>LOTES</Text><Text style={n.tradeValue}>{op.volume}</Text></View></View>{op.status==='SUBMITTED'?<Text style={n.tradeExpiry}>SOLICITUD RECIBIDA · VALIDANDO ESTADO EN EXNESS</Text>:op.autoExecuted?<Text style={n.tradeExpiry}>ORDEN ENVIADA AUTOMATICAMENTE · CONFIRMADA EN EXNESS</Text>:<Text style={n.tradeExpiry}>Disponible durante 2:00 min · restante {formatDuration(Math.max(0,op.expiresAt-operationTick))}</Text>}{!op.autoExecuted&&<View style={n.tradeButtons}><Pressable disabled={tradeSubmitting} onPress={()=>void ignoreOperation(op)} style={[n.tradeIgnore,tradeSubmitting&&{opacity:.5}]}><Text style={n.tradeIgnoreText}>IGNORAR</Text></Pressable>{!op.autoExecuted&&<Pressable disabled={tradeSubmitting} onPress={()=>void confirmOperationLimitOrder(op)} style={[n.tradeConfirm,tradeSubmitting&&{opacity:.5}]}>{tradeSubmitting?<ActivityIndicator color="#0b0e13"/>:<Text style={n.tradeConfirmText}>CONFIRMAR</Text>}</Pressable>}</View>}</View>})}
   </View>

   <View style={n.questionBox}>
    <View style={n.analysisTitleRow}><Text style={n.panelTitle}>ANALIZAR DATOS</Text><Pressable onPress={toggleSuggestions} style={n.ideaButton}><Text style={n.ideaIcon}>💡</Text></Pressable></View>
    <Pressable onPress={()=>{setImportPickerMode('analysis');if(analysisQueue.length){setSelectedImportIds(analysisQueue.map(x=>x.id));setImportPickerOpen(true);}else setImportPickerOpen(true);}} style={[n.importSelector,analysisImport&&n.importSelectorLoaded,importSelectionLoading&&n.importSelectorLoading]}>
      <Text style={[n.importSelected,analysisImport&&n.importSelectedLoaded,importSelectionLoading&&n.importSelectedLoading]}>{importSelectionLoading?'Cargando par...':analysisQueue.length===1?analysisQueue[0].symbol+' · '+analysisQueue[0].timeframe:analysisQueue.length>1?analysisQueue.length+' análisis en cola':'Seleccionar par y timeframe importado'}</Text>
      <Text style={[n.importArrow,analysisImport&&n.importArrowLoaded]}>{analysisImport?'✕':importSelectionLoading?'⟳':'▼'}</Text>
    </Pressable>
    <View style={n.questionInputContainer}><TextInput value={question} onChangeText={setQuestion} multiline placeholder="Ej.: What trend is currently visible according to the imported data?" placeholderTextColor="#6f7785" style={n.questionInput}/></View>
    <Pressable disabled={busy||!analysisImport} onPress={()=>void ask()} style={[n.askButton,n.askButtonFull,(busy||!analysisImport)&&{opacity:.5}]}>{busy?<ActivityIndicator color="#0b0e13"/>:<Text style={n.askText}>CONSULTAR</Text>}</Pressable>
   </View>

   <View style={n.panel}>
    <View style={n.panelHeader}><Text style={n.panelTitle}>ANÁLISIS AUTOMÁTICO</Text><Pressable onPress={toggleAutoAnalysis} style={{paddingHorizontal:13,paddingVertical:8,borderRadius:8,backgroundColor:autoAnalysisEnabled?'#153c29':'#3b171b',borderWidth:1,borderColor:autoAnalysisEnabled?'#28d17c':'#e05252'}}><Text style={{color:autoAnalysisEnabled?'#28d17c':'#e05252',fontSize:11,fontWeight:'900'}}>{autoAnalysisEnabled?'ACTIVADO':'DESACTIVADO'}</Text></Pressable></View>
    <Text style={n.settingsSub}>Se ejecuta después del cierre de vela, actualiza datos e indicadores y consulta la cotización actual. Funciona mientras la aplicación permanece abierta en primer plano, incluso al cambiar de pestaña. Las frecuencias 6H/12H se alinean con el cierre del timeframe seleccionado. Este programador no abre órdenes por sí solo: para eso debe estar activado OPERACION AUTOMATICA.</Text>
    <View style={{flexDirection:'row',gap:6,flexWrap:'wrap'}}>
     {([{value:'CLOSE',label:'CADA CIERRE'},{value:'6H',label:'CADA 6 HORAS'},{value:'12H',label:'CADA 12 HORAS'}] as const).map(option=><Pressable key={option.value} onPress={()=>setScheduleFrequency(option.value)} style={{paddingHorizontal:10,paddingVertical:8,borderRadius:8,borderWidth:1,borderColor:scheduleFrequency===option.value?'#28d17c':'#3b4350',backgroundColor:scheduleFrequency===option.value?'rgba(40,209,124,0.12)':'#0f131a'}}><Text style={{color:scheduleFrequency===option.value?'#28d17c':'#dce1e9',fontSize:10,fontWeight:'900'}}>{option.label}</Text></Pressable>)}
    </View>
    <Pressable onPress={chooseAutomaticQuestion} style={{minHeight:42,borderWidth:1,borderColor:'#28d17c',borderRadius:8,alignItems:'flex-start',justifyContent:'center',paddingHorizontal:12,backgroundColor:'#0f131a'}}><Text style={{color:'#28d17c',fontSize:10,fontWeight:'900'}}>PREGUNTA AUTOMÁTICA · IDEA {autoAnalysisQuestionIndex+1}</Text><Text numberOfLines={2} style={{color:'#dce1e9',fontSize:11,marginTop:4}}>{QUICK_QUESTIONS[autoAnalysisQuestionIndex]}</Text></Pressable>
    <Pressable onPress={()=>{setImportPickerMode('schedule');setSelectedImportIds([]);setImportPickerOpen(true);}} style={{minHeight:42,borderWidth:1,borderColor:'#3b4350',borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a'}}><Text style={{color:'#fff',fontSize:11,fontWeight:'900'}}>+ AGREGAR PARES Y TIMEFRAMES</Text></Pressable>
    {autoAnalysisSchedules.length===0?<Text style={n.empty}>Todavía no hay análisis programados.</Text>:autoAnalysisSchedules.map(schedule=><View key={schedule.id} style={{flexDirection:'row',alignItems:'center',gap:8,borderWidth:1,borderColor:'#303744',borderRadius:9,padding:10,backgroundColor:'#0f131a'}}>
      <View style={{flex:1,gap:3}}><Text style={{color:'#fff',fontWeight:'900',fontSize:12}}>{schedule.symbol} · {schedule.timeframe}</Text><Text style={{color:'#9da6b5',fontSize:10}}>{schedule.frequency==='CLOSE'?'Cada cierre de vela':(schedule.frequency==='6H'?'Frecuencia solicitada 6H':'Frecuencia solicitada 12H')+' · '+scheduleIntervalLabel(scheduleIntervalMs(schedule))} · {schedule.lastRunAt?safeDate(schedule.lastRunAt):'Pendiente de primera ejecución'}</Text><Text style={{color:schedule.lastStatus.startsWith('ERROR')?'#e05252':'#9da6b5',fontSize:10}}>{schedule.lastStatus}</Text></View>
      <Pressable onPress={()=>removeAutoSchedule(schedule.id)} style={{padding:8}}><Text style={{color:'#e05252',fontWeight:'900'}}>ELIMINAR</Text></Pressable>
    </View>)}
    {autoAnalysisEnabled&&<Text style={{color:appIsActive?'#28d17c':'#f0a429',fontSize:10,fontWeight:'900'}}>{!appIsActive?'PAUSADO · APLICACIÓN EN SEGUNDO PLANO':autoAnalysisRunning?'EJECUTANDO ANÁLISIS...':'PROGRAMADOR ACTIVO · PRIMER PLANO'}</Text>}
   </View>

   <View style={n.panel}>
    <Pressable onPress={()=>setProvidersExpanded(v=>!v)} style={n.panelHeaderToggle}>
     <Text style={n.arrow}>{providersExpanded?'▲':'▼'}</Text>
     <Text style={n.panelTitle}>PROVEEDORES</Text>
     <Text style={n.historyCount}>{activeProviders.length}/{effectiveProviders.length}</Text>
    </Pressable>
    {providersExpanded&&<View style={[n.providerGrid,{position:'relative'}]}>
     {effectiveProviders.map((p,index)=><Pressable key={p.id} onPress={()=>toggleProvider(p.id)} style={[n.providerSquare,{borderColor:statusColor(p.status,activeIds.includes(p.id)),backgroundColor:p.status==='online'&&activeIds.includes(p.id)?'rgba(40,209,124,0.16)':'#0f131a'}]}>
       <Text style={n.providerNumber}>{index+1}</Text><Image source={providerAsset(p.provider)} style={n.providerLogo} resizeMode="contain"/><Text style={[n.providerInitial,{color:statusColor(p.status,activeIds.includes(p.id))}]}>{initials(p.provider)}</Text><Text style={n.providerModelText} numberOfLines={1}>{providerModelName(p.model)}</Text>
     </Pressable>)}
     <Pressable disabled={!busy} onPress={()=>void cancelCurrentAnalysis()} style={[n.analysisCancelButton,!busy&&{opacity:.35}]}><Text style={n.analysisCancelText}>✕</Text></Pressable>
    </View>}
   </View>


   <View style={n.panel}>
    <View style={n.panelHeader}><Pressable onPress={toggleImportsHistory} style={n.panelHeaderToggle}><Text style={n.arrow}>{importsExpanded?'▲':'▼'}</Text><Text style={n.panelTitle}>HISTORIAL DE IMPORTACIONES</Text><Text style={n.historyCount}>{imports.length}</Text></Pressable><Pressable onPress={()=>setImportFilterOpen(v=>!v)} style={n.historyIconButton}><Text style={n.historyIcon}>⌕</Text></Pressable></View>
    {importsExpanded&&importFilterOpen&&<View style={n.filterPanel}>
      <Text style={n.filterTitle}>FILTROS</Text>
      <Text style={n.filterSection}>PARES</Text>
      <View style={n.filterRow}>{availableImportPairs.map(pair=><Pressable key={pair} onPress={()=>setImportPairFilter(current=>current===pair?null:pair)} style={[n.filterChip,importPairFilter===pair&&n.filterChipActive]}><Text style={[n.filterChipText,importPairFilter===pair&&n.filterChipTextActive]}>{pair}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>TIMEFRAME</Text>
      <View style={n.filterRow}>{['M1','M5','M15','M30','H1','H4'].map(tf=><Pressable key={tf} onPress={()=>setImportTfFilter(current=>current===tf?null:tf)} style={[n.filterChip,n.filterChipTimeframe,importTfFilter===tf&&n.filterChipActive]}><Text style={[n.filterChipText,n.filterChipTimeframeText,importTfFilter===tf&&n.filterChipTextActive]}>{tf}</Text></Pressable>)}</View>
      <Pressable onPress={clearImportFilters} style={n.clearFilterButton}><Text style={n.clearFilterText}>ELIMINAR TODOS LOS FILTROS</Text></Pressable>
    </View>}
    {importsExpanded&&filteredImports.map(item=>{const state=refreshingImports[item.id];return <View key={item.id} style={[n.importRow,detailsImport?.id===item.id&&n.importRowSelected]}><Pressable onPress={()=>setDetailsImport(item)} style={n.importRowMain}><Text style={n.importPair}>{item.symbol}</Text><Text style={n.importTf}>{item.timeframe}</Text><Text style={[n.importStatus,item.status==='OK'?n.importStatusOk:n.importStatusPartial]}>{item.status}</Text><Text style={n.importMeta}>{item.received}/{item.requested}</Text></Pressable><Pressable disabled={state==='loading'} onPress={()=>void refreshImport(item)} style={n.refreshImportButton}><Text style={[n.refreshImportIcon,state==='loading'&&n.refreshImportLoading,state==='success'&&n.refreshImportSuccess]}>{state==='loading'?'⟳':state==='success'?'⟳':'⟳'}</Text></Pressable></View>})}
    {importsExpanded&&detailsImport&&<View style={n.detailBox}><View style={n.detailHeader}><Text style={n.panelTitle}>{detailsImport.symbol} · {detailsImport.timeframe}</Text><Pressable onPress={()=>setDetailsImport(null)}><Text style={n.close}>×</Text></Pressable></View><Text style={n.detail}>Cantidad de velas: {detailsImport.received}</Text><Text style={n.detail}>Huecos: {detailsImport.gapCount??0}</Text><Text style={n.detail}>Primer vela: {safeDate(detailsImport.firstCandle)}</Text><Text style={n.detail}>Última vela: {safeDate(detailsImport.lastCandle)}</Text>{detailsImport.missingCandles!==undefined&&<Text style={n.detail}>Velas faltantes: {detailsImport.missingCandles}</Text>}</View>}
   </View>
   <View style={n.operationActions}>
    <Pressable onPress={()=>setOperationsOpen(true)} style={n.historySecondaryButton}><Text style={n.historySecondaryText}>HISTORIAL DE OPERACIONES</Text><Text style={n.historySecondaryCount}>{operations.length}</Text></Pressable>
    <Pressable onPress={()=>{setStatsOpen(true);void refreshRealizedPnl();}} style={n.historySecondaryButton}><Text style={n.historySecondaryText}>ESTADÍSTICAS DE ASISTENTES</Text></Pressable>
   </View>
 </ScrollView>;
 <Modal visible={historyFullscreen} animationType="slide" presentationStyle="fullScreen" onRequestClose={()=>setHistoryFullscreen(false)}>
  <View style={n.fullscreen}>
   <View style={n.fullscreenHeader}><Pressable onPress={()=>setHistoryFullscreen(false)} style={n.fullscreenClose}><Text style={n.fullscreenCloseText}>✕</Text></Pressable><Text style={n.fullscreenTitle}>HISTORIAL DE CONVERSACIÓN</Text><View style={n.historyActions}><Pressable onPress={()=>setConversationFilterOpen(v=>!v)} style={n.historyIconButton}><Text style={n.historyIcon}>⌕</Text></Pressable><Pressable onPress={()=>void clearChat()} style={n.historyIconButton}><Text style={n.historyIcon}>⌫</Text></Pressable><Pressable onPress={()=>void saveChat()} style={n.historyIconButton}><Text style={n.historyIcon}>⇩</Text></Pressable></View></View>
   {conversationFilterOpen&&<View style={n.fullscreenFilterOverlay}>
    <View style={n.filterPanel}>
      <Text style={n.filterTitle}>FILTRO DE CONVERSACIÓN</Text>
      <Text style={n.filterSection}>PARES</Text>
      <View style={n.filterRow}>{availableConversationPairs.map(pair=><Pressable key={pair} onPress={()=>setConversationPairFilter(current=>current===pair?null:pair)} style={[n.filterChip,conversationPairFilter===pair&&n.filterChipActive]}><Text style={[n.filterChipText,conversationPairFilter===pair&&n.filterChipTextActive]}>{pair}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>SIGNAL</Text>
      <View style={n.filterRow}>{[['WAIT','WAIT'],['BUY','BUY'],['SELL','SELL']].map(([label,value])=><Pressable key={value} onPress={()=>setConversationSignalFilter(current=>current===value?null:value as any)} style={[n.filterChip,n.filterChipSignal,conversationSignalFilter===value&&n.filterChipActive]}><Text style={[n.filterChipText,n.filterChipSignalText,conversationSignalFilter===value&&n.filterChipTextActive]}>{label}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>PROVEEDORES</Text>
      <View style={n.filterRow}>{(['GROQ','GEMINI','NVIDIA','CLOUDFLARE','OPENROUTER','TS'] as string[]).map(provider=><Pressable key={provider} onPress={()=>toggleConversationProvider(provider)} style={[n.filterChip,n.filterChipProvider,conversationProviders.includes(provider)&&n.filterChipActive]}>{provider!=='TS'&&<Image source={providerAsset(provider.toLowerCase() as AiProvider)} style={n.filterProviderIcon} resizeMode="contain" />}<Text style={[n.filterChipText,conversationProviders.includes(provider)&&n.filterChipTextActive]}>{provider==='GROQ'?'G':provider==='GEMINI'?'G':provider==='NVIDIA'?'N':provider==='CLOUDFLARE'?'C':provider==='OPENROUTER'?'O':'TS'}</Text></Pressable>)}</View>
      <Text style={n.filterSection}>OPERACIONES</Text>
      <View style={n.filterRow}><Pressable onPress={()=>toggleConversationProvider('operation-ignored')} style={[n.filterChip,conversationProviders.includes('operation-ignored')&&n.filterChipActive]}><Text style={[n.filterChipText,conversationProviders.includes('operation-ignored')&&n.filterChipTextActive]}>IGNORADAS</Text></Pressable><Pressable onPress={()=>toggleConversationProvider('operation-opened')} style={[n.filterChip,conversationProviders.includes('operation-opened')&&n.filterChipActive]}><Text style={[n.filterChipText,conversationProviders.includes('operation-opened')&&n.filterChipTextActive]}>ABIERTAS</Text></Pressable></View>
      <Pressable onPress={clearConversationFilters} style={n.clearFilterButton}><Text style={n.clearFilterText}>ELIMINAR TODOS LOS FILTROS</Text></Pressable>
    </View>
   </View>}
   <ScrollView ref={historyScrollRef} style={n.fullscreenScroll} contentContainerStyle={n.fullscreenContent}>
    {filteredMessages.length>historyVisibleCount&&<Pressable onPress={()=>setHistoryVisibleCount(v=>Math.min(filteredMessages.length,v+50))} style={n.copyAllButton}><Text style={n.copyAllText}>CARGAR MENSAJES ANTERIORES ({filteredMessages.length-historyVisibleCount})</Text></Pressable>}
    {displayedMessages.length===0?<Text style={n.empty}>No hay conversaciones que coincidan con los filtros.</Text>:displayedMessages.map(m=>{const signal=m.kind==='consensus'?'CONSENSUS':messageSignal(m);if(m.kind==='operation-ignored'||m.kind==='operation-opened')return <View key={m.id} style={[n.message,m.kind==='operation-opened'?n.messageOperationOpened:n.messageOperationIgnored]}><View style={n.messageHead}><Text style={n.providerName}>TS</Text><Text style={n.latency}>{safeDate(m.at)}</Text></View><Text style={n.operationNotice}>{m.answer}</Text></View>;return <View key={m.id} style={[n.message,m.error&&n.messageError,signal==='BUY'&&n.messageBuy,signal==='SELL'&&n.messageSell,signal==='WAIT'&&n.messageWait,signal==='CONSENSUS'&&n.messageConsensus]}>
     <View style={n.messageHead}><Text style={n.providerName}>{m.provider}</Text><Text style={n.latency}>{m.ms} ms · {(m.ms/1000).toFixed(2)} s</Text></View>
     <View style={n.chatBubble}><View style={n.bubbleHead}><Text style={n.bubbleLabel}>Tinchodoko · {safeDate(m.at)}</Text><Pressable onPress={()=>void copyText(`Tinchodoko · ${safeDate(m.at)}\n\nPregunta\n${m.question}`)}><Text style={n.clip}>⌇</Text></Pressable></View><Text style={n.question}>{m.question}</Text></View>
     <View style={[n.chatBubble,n.answerBubble]}><View style={n.bubbleHead}><Text style={n.bubbleLabel}>{m.provider} · {m.model} · {safeDate(m.at)}</Text><Pressable onPress={()=>void copyText(`${m.provider} · ${m.model} · ${safeDate(m.at)}\n\nResponse time: ${m.ms} ms (${(m.ms/1000).toFixed(2)} s)\n\n${m.answer}`)}><Text style={n.clip}>⌇</Text></Pressable></View><Text style={n.answer}>{m.answer}</Text></View>
     </View>})}
    {messages.length>0&&<Pressable onPress={()=>void copyGroup(messages[messages.length-1].question)} style={n.copyAllButton}><Text style={n.copyAllIcon}>⌇</Text><Text style={n.copyAllText}>COPIAR RESPUESTAS DE LA ÚLTIMA CONSULTA</Text></Pressable>}
    {pendingOperations.map(op=>{const c=operationAgentsCount(op);return <View key={op.id} style={[n.tradeCard,op.signal==='BUY'?n.tradeCardBuy:n.tradeCardSell]}><View style={n.tradeHeader}><Text style={[n.tradeTitle,op.signal==='BUY'?n.tradeTitleBuy:n.tradeTitleSell]}>{op.autoExecuted?'OPERACION CONFIRMADA':'CUADRO DE OPERACION '+op.signal}</Text><Text style={n.tradePair}>{op.pair} · {op.timeframe}</Text></View><View style={n.confidenceRow}><Text style={n.confidenceLabel}>TS CONSENSO {op.signal}</Text><Text style={n.confidenceValue}>{c.winners}/{c.total}</Text></View><View style={n.tradeFields}><View style={n.tradeField}><Text style={n.tradeLabel}>ENTRY</Text><Text style={n.tradeValue}>{op.entry??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>TP</Text><Text style={n.tradeTpValue}>{op.tp??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>SL</Text><Text style={n.tradeSlValue}>{op.sl??'—'}</Text></View><View style={n.tradeField}><Text style={n.tradeLabel}>LOTES</Text><Text style={n.tradeValue}>{op.volume}</Text></View></View>{op.autoExecuted?<Text style={n.tradeExpiry}>ORDEN ENVIADA AUTOMATICAMENTE · CONFIRMADA EN EXNESS</Text>:<Text style={n.tradeExpiry}>Disponible durante 2:00 min · restante {formatDuration(Math.max(0,op.expiresAt-operationTick))}</Text>}<Pressable disabled={tradeSubmitting} onPress={()=>void confirmOperationLimitOrder(op)} style={[n.tradeConfirm,tradeSubmitting&&{opacity:.5}]}>{tradeSubmitting?<ActivityIndicator color="#0b0e13"/>:<Text style={n.tradeConfirmText}>CONFIRMAR</Text>}</Pressable></View>})}
    <View style={n.fullscreenQuestionBox}>
     <View style={n.analysisTitleRow}><Text style={n.panelTitle}>ANALIZAR DATOS</Text><Pressable onPress={toggleSuggestions} style={n.ideaButton}><Text style={n.ideaIcon}>💡</Text></Pressable></View>
     <TextInput value={question} onChangeText={setQuestion} multiline placeholder="Ej.: What trend is currently visible according to the imported data?" placeholderTextColor="#6f7785" style={n.fullscreenQuestionInput}/>
     <Pressable disabled={busy||!analysisImport} onPress={()=>void ask()} style={[n.askButton,n.askButtonFull,(busy||!analysisImport)&&{opacity:.5}]}>{busy?<ActivityIndicator color="#0b0e13"/>:<Text style={n.askText}>CONSULTAR</Text>}</Pressable>
     <Pressable onPress={()=>{if(analysisQueue.length){setSelectedImportIds(analysisQueue.map(x=>x.id));setImportPickerOpen(true);}else setImportPickerOpen(true);}} style={[n.importSelector,analysisImport&&n.importSelectorLoaded,importSelectionLoading&&n.importSelectorLoading]}>
      <Text style={[n.importSelected,analysisImport&&n.importSelectedLoaded,importSelectionLoading&&n.importSelectedLoading]}>{importSelectionLoading?'Cargando par...':analysisQueue.length===1?analysisQueue[0].symbol+' · '+analysisQueue[0].timeframe:analysisQueue.length>1?analysisQueue.length+' análisis en cola':'Seleccionar par y timeframe importado'}</Text>
      <Text style={[n.importArrow,analysisImport&&n.importArrowLoaded]}>{analysisImport?'✕':importSelectionLoading?'⟳':'▼'}</Text>
     </Pressable>    </View>

    <View style={n.panel}>
     <Pressable onPress={()=>setProvidersExpanded(v=>!v)} style={n.panelHeaderToggle}>
      <Text style={n.arrow}>{providersExpanded?'▲':'▼'}</Text>
      <Text style={n.panelTitle}>PROVEEDORES</Text>
      <Text style={n.historyCount}>{activeProviders.length}/{effectiveProviders.length}</Text>
     </Pressable>
     {providersExpanded&&<View style={[n.providerGrid,{position:'relative'}]}>
      {effectiveProviders.map((p,index)=><Pressable key={p.id} onPress={()=>toggleProvider(p.id)} style={[n.providerSquare,{borderColor:statusColor(p.status,activeIds.includes(p.id)),backgroundColor:p.status==='online'&&activeIds.includes(p.id)?'rgba(40,209,124,0.16)':'#0f131a'}]}>
        <Text style={n.providerNumber}>{index+1}</Text><Image source={providerAsset(p.provider)} style={n.providerLogo} resizeMode="contain"/><Text style={[n.providerInitial,{color:statusColor(p.status,activeIds.includes(p.id))}]}>{initials(p.provider)}</Text><Text style={n.providerModelText} numberOfLines={1}>{providerModelName(p.model)}</Text>
      </Pressable>)}
      <Pressable disabled={!busy} onPress={()=>void cancelCurrentAnalysis()} style={[n.analysisCancelButton,!busy&&{opacity:.35}]}><Text style={n.analysisCancelText}>✕</Text></Pressable>
     </View>}
    </View>
   </ScrollView>
   <Pressable onPress={()=>historyScrollRef.current?.scrollToEnd({animated:true})} style={n.historyJumpButton}><Text style={n.historyJumpText}>↓</Text></Pressable>
  </View>
 </Modal>
 <Modal visible={suggestionsOpen} transparent animationType="fade" onRequestClose={()=>setSuggestionsOpen(false)}>
  <View style={n.popupBackdrop}>
   <View style={n.popupCard}>
    <View style={n.popupHeader}><Text style={n.popupTitle}>{suggestionsMode==='automatic'?'PREGUNTA DEL ANÁLISIS AUTOMÁTICO':'IDEAS'}</Text><Pressable onPress={()=>setSuggestionsOpen(false)} style={n.popupClose}><Text style={n.popupCloseText}>✕</Text></Pressable></View>
    <ScrollView style={n.popupScroll} contentContainerStyle={n.popupContent}>
     {QUICK_QUESTIONS.map((item,index)=><Pressable key={item} onPress={()=>{if(suggestionsMode==='automatic')setAutoAnalysisQuestionIndex(index);else setQuestion(item);setSuggestionsOpen(false);}} style={n.suggestionRow}><Text style={n.suggestionNumber}>{index+1}</Text><Text style={n.suggestionText}>{item}</Text></Pressable>)}
    </ScrollView>
   </View>
  </View>
 </Modal>
 <Modal visible={importPickerOpen} transparent animationType="fade" onRequestClose={()=>setImportPickerOpen(false)}>
  <View style={n.popupBackdrop}>
   <View style={n.popupCard}>
    <View style={n.popupHeader}><Text style={n.popupTitle}>{importPickerMode==='schedule'?'AGREGAR ANÁLISIS AUTOMÁTICOS':'SELECCIONAR PAR Y TIMEFRAME'}</Text><Pressable onPress={()=>setImportPickerOpen(false)} style={n.popupClose}><Text style={n.popupCloseText}>✕</Text></Pressable></View>
    <ScrollView style={n.popupScroll} contentContainerStyle={n.popupContent}>
     <View style={n.importTableHeader}><Text style={n.importHeaderPair}>PAR (DD-MM-FF-HH)</Text><Text style={n.importHeaderTf}>TIMEFRAME</Text><Text style={n.importHeaderCount}>CANTIDAD DE VELAS</Text></View>
     {imports.map(item=>{const selected=selectedImportIds.includes(item.id);return <Pressable key={item.id} onPress={()=>toggleImportedMarket(item)} style={[n.importOption,selected&&n.importOptionSelected]}><Text style={n.importOptionPair}>{item.symbol} ({formatImportStamp(item.at)})</Text><Text style={n.importOptionTf}>{item.timeframe}</Text><Text style={n.importOptionMeta}>{item.received}</Text></Pressable>})}
     <Pressable onPress={importPickerMode==='schedule'?confirmScheduleSelection:confirmImportedSelection} style={n.queueConfirmButton}><Text style={n.queueConfirmText}>{importPickerMode==='schedule'?'AGREGAR PROGRAMACIONES':'CONFIRMAR'}</Text></Pressable>
    </ScrollView>
   </View>
  </View>
 </Modal>

 <Modal visible={operationsOpen} animationType="slide" presentationStyle="fullScreen" onRequestClose={()=>setOperationsOpen(false)}>
  <View style={n.fullscreen}>
   <View style={n.modalHeader}><Pressable onPress={()=>setOperationsOpen(false)} style={n.modalClose}><Text style={n.modalCloseText}>✕</Text></Pressable><Text style={n.modalHeaderTitle}>HISTORIAL DE OPERACIONES</Text><Text style={n.historyCount}>{filteredOperations.length}</Text></View>
   <ScrollView style={n.statsScroll} contentContainerStyle={n.modalBody}>
    <View style={n.filterPanel}><Text style={n.filterTitle}>FILTROS</Text><Text style={n.filterSection}>PAR</Text><View style={n.statsFilterRow}>{availableOperationPairs.map(pair=><Pressable key={pair} onPress={()=>setOperationPairFilter(v=>v===pair?null:pair)} style={[n.statsFilter,operationPairFilter===pair&&n.statsFilterActive]}><Text style={[n.statsFilterText,operationPairFilter===pair&&n.statsFilterTextActive]}>{pair}</Text></Pressable>)}</View><Text style={n.filterSection}>TIMEFRAME</Text><View style={n.statsFilterRow}>{availableOperationTimeframes.map(tf=><Pressable key={tf} onPress={()=>setOperationTfFilter(v=>v===tf?null:tf)} style={[n.statsFilter,operationTfFilter===tf&&n.statsFilterActive]}><Text style={[n.statsFilterText,operationTfFilter===tf&&n.statsFilterTextActive]}>{tf}</Text></Pressable>)}</View><Pressable onPress={()=>{setOperationPairFilter(null);setOperationTfFilter(null);}} style={n.clearFilterButton}><Text style={n.clearFilterText}>ELIMINAR FILTROS</Text></Pressable></View>
    {filteredOperations.length===0?<Text style={n.modalEmpty}>Todavía no hay operaciones recomendadas por el TS.</Text>:filteredOperations.slice().reverse().map(op=>{const parts=op.consensus.split('/');const total=Math.max(1,Number(parts[1])||op.agents.length);const winners=Number(parts[0])||op.agents.filter(a=>a.signal===op.signal).length;return <View key={op.id} style={[n.operationCard,{borderColor:op.signal==='BUY'?'#28d17c':'#e05252'}]}><View style={n.operationHead}><Text style={[n.operationSignal,{color:op.signal==='BUY'?'#28d17c':'#e05252'}]}>{op.signal}</Text><Text style={n.operationPair}>{op.pair}</Text><Text style={n.operationMeta}>{op.timeframe}</Text></View><Text style={n.operationMeta}>{safeDate(op.recommendedAt)}</Text><View style={n.operationConsensusRow}><Text style={n.operationConsensusLabel}>CONSENSO {op.consensus}</Text><View style={n.operationBars}>{Array.from({length:total},(_,i)=><View key={i} style={[n.operationBar,i<winners?n.operationBarGood:n.operationBarOther]}/>)}</View></View><View style={n.operationFields}><View style={n.operationField}><Text style={n.operationLabel}>ENTRADA</Text><Text style={n.operationValue}>{op.entry??'—'}</Text></View><View style={n.operationField}><Text style={n.operationLabel}>LOTES</Text><Text style={n.operationValue}>{op.volume}</Text></View><View style={n.operationField}><Text style={n.operationLabel}>TP</Text><Text style={n.operationTp}>{op.tp??'—'}</Text></View><View style={n.operationField}><Text style={n.operationLabel}>SL</Text><Text style={n.operationSl}>{op.sl??'—'}</Text></View></View><View style={n.operationOutcomeRow}><Pressable onPress={()=>setOperationOutcome(op.id,'TP')} style={[n.operationOutcomeButton,op.outcome==='TP'&&n.operationTpSelected]}><Text style={n.operationTpText}>TP · GANADA</Text></Pressable><Pressable onPress={()=>setOperationOutcome(op.id,'SL')} style={[n.operationOutcomeButton,op.outcome==='SL'&&n.operationSlSelected]}><Text style={n.operationSlText}>SL · PERDIDA</Text></Pressable></View><Text style={n.operationDuration}>{op.outcome?'Resultado: '+op.outcome+' · Tiempo: '+operationDuration(op):'Pendiente · Seleccioná TP o SL para cerrar la operación'}</Text></View>})}
   </ScrollView>
  </View>
 </Modal>
 <Modal visible={statsOpen} animationType="slide" presentationStyle="fullScreen" onRequestClose={()=>setStatsOpen(false)}>
  <View style={n.fullscreen}><View style={n.modalHeader}><Pressable onPress={()=>setStatsOpen(false)} style={n.modalClose}><Text style={n.modalCloseText}>✕</Text></Pressable><Text style={n.modalHeaderTitle}>ESTADÍSTICAS DE ASISTENTES</Text></View>
   <ScrollView style={n.statsScroll} contentContainerStyle={n.modalBody}><View style={n.filterPanel}><Text style={n.filterTitle}>RANGO DE DATOS</Text><Text style={n.filterSection}>PAR</Text><View style={n.statsFilterRow}>{availableOperationPairs.map(pair=><Pressable key={pair} onPress={()=>setOperationPairFilter(v=>v===pair?null:pair)} style={[n.statsFilter,operationPairFilter===pair&&n.statsFilterActive]}><Text style={[n.statsFilterText,operationPairFilter===pair&&n.statsFilterTextActive]}>{pair}</Text></Pressable>)}</View><Text style={n.filterSection}>TIMEFRAME</Text><View style={n.statsFilterRow}>{availableOperationTimeframes.map(tf=><Pressable key={tf} onPress={()=>setOperationTfFilter(v=>v===tf?null:tf)} style={[n.statsFilter,operationTfFilter===tf&&n.statsFilterActive]}><Text style={[n.statsFilterText,operationTfFilter===tf&&n.statsFilterTextActive]}>{tf}</Text></Pressable>)}</View></View>
    {(()=>{const resolved=filteredOperations.filter(op=>op.outcome).sort((a,b)=>a.recommendedAt-b.recommendedAt);const tpCount=resolved.filter(op=>op.outcome==='TP').length,slCount=resolved.filter(op=>op.outcome==='SL').length;const avgMs=resolved.length?resolved.reduce((sum,op)=>sum+(op.resolvedAt!-op.recommendedAt),0)/resolved.length:0;const modelMap=new Map<string,{model:string;provider:string;buy:number;sell:number;wait:number;hits:number;misses:number}>();resolved.forEach(op=>op.agents.forEach(agent=>{const key=agent.model;const current=modelMap.get(key)??{model:agent.model,provider:agent.provider,buy:0,sell:0,wait:0,hits:0,misses:0};if(agent.signal==='BUY')current.buy++;else if(agent.signal==='SELL')current.sell++;else current.wait++;if(agent.signal===op.signal){if(op.outcome==='TP')current.hits++;else current.misses++;}modelMap.set(key,current);}));const modelRows=Array.from(modelMap.values()).sort((a,b)=>(b.hits-b.misses)-(a.hits-a.misses)||b.buy+b.sell-a.buy-a.sell);let running=0;const graph=resolved.map((op,index)=>{running+=op.outcome==='TP'?1:-1;return {op,index,net:running};});const maxAbs=Math.max(1,...graph.map(x=>Math.abs(x.net)));const graphWidth=Math.max(320,graph.length*44+30);return <>
     <View style={n.statsBox}><Text style={[n.statsValue,realizedPnl!==null&&{color:realizedPnl>=0?'#28d17c':'#e05252'}]}>{pnlLoading?'…':realizedPnl===null?'—':(realizedPnl>=0?'+':'')+realizedPnl.toFixed(2)+' USD'}</Text><Text style={n.statsLabel}>PNL REALIZADO · ASISTENTES IA</Text><Pressable onPress={()=>void refreshRealizedPnl()} style={n.statsPnlRefresh}><Text style={n.statsPnlRefreshText}>ACTUALIZAR DESDE EXNESS</Text></Pressable></View>
     <View style={n.statsSummary}><View style={n.statsBox}><Text style={n.statsValue}>{filteredOperations.length}</Text><Text style={n.statsLabel}>OPERACIONES</Text></View><View style={n.statsBox}><Text style={n.statsValue}>{tpCount}</Text><Text style={n.statsLabel}>TP GANADAS</Text></View><View style={n.statsBox}><Text style={n.statsValue}>{slCount}</Text><Text style={n.statsLabel}>SL PERDIDAS</Text></View><View style={n.statsBox}><Text style={n.statsValue}>{resolved.length?((tpCount/resolved.length)*100).toFixed(0)+'%':'—'}</Text><Text style={n.statsLabel}>WIN RATE</Text></View></View>
     <View style={n.statsChartWrap}><Text style={n.filterTitle}>EVOLUCIÓN TP / SL</Text><ScrollView horizontal showsHorizontalScrollIndicator={false}><View style={[n.statsChart,{width:graphWidth}]}><View style={n.statsAxis}/><Text style={n.statsChartLabelTop}>+ TP</Text><Text style={n.statsChartLabelBottom}>− SL</Text>{graph.map((point,i)=>{const x=15+i*44;const y=109-(point.net/maxAbs)*85;const prev=i>0?graph[i-1]:null;let line=null;if(prev){const px=15+(i-1)*44;const py=109-(prev.net/maxAbs)*85;const dx=x-px,dy=y-py;const len=Math.sqrt(dx*dx+dy*dy);const angle=Math.atan2(dy,dx)*180/Math.PI;line=<View style={{position:'absolute',left:(px+x)/2-len/2,top:(py+y)/2-1,width:len,height:2,backgroundColor:point.op.outcome==='TP'?'#28d17c':'#e05252',transform:[{rotate:angle+'deg'}]}}/>;}return <React.Fragment key={point.op.id}>{line}<View style={{position:'absolute',left:x-4,top:y-4,width:8,height:8,borderRadius:4,backgroundColor:point.op.outcome==='TP'?'#28d17c':'#e05252'}}/><Text style={{position:'absolute',left:x-15,top:112,color:'#8f98a8',fontSize:7,width:30,textAlign:'center'}}>{i+1}</Text></React.Fragment>;})}</View></ScrollView><Text style={n.operationMeta}>{resolved.length?'Último: '+resolved.length+' operaciones cerradas · '+tpCount+' TP / '+slCount+' SL':'Marcá TP o SL en las operaciones para comenzar a generar la estadística.'}</Text></View>
     <View style={n.statsBox}><Text style={n.statsValue}>{resolved.length?formatDuration(avgMs):'—'}</Text><Text style={n.statsLabel}>TIEMPO PROMEDIO DE OPERACIÓN</Text></View><Text style={n.filterTitle}>RENDIMIENTO POR MODELO</Text>{modelRows.length===0?<Text style={n.modalEmpty}>Aún no hay operaciones cerradas con votos de agentes.</Text>:modelRows.map(row=><View key={row.model} style={n.statsModelRow}><View style={n.statsModelHead}><Text style={n.statsModelName}>{providerModelName(row.model)}</Text><Text style={n.statsModelProvider}>{row.provider}</Text></View><Text style={n.statsModelStats}>BUY {row.buy} · SELL {row.sell} · WAIT {row.wait} · Aciertos {row.hits} · Fallos {row.misses}</Text></View>)}</>;})()}
   </ScrollView>
  </View>
 </Modal>
 <Modal visible={instructionsEditorOpen} animationType="slide" presentationStyle="fullScreen" onRequestClose={()=>Alert.alert('CANCELAR EDICIÓN','¿Realmente desea cancelar? Cualquier cambio realizado se perderá.',[{text:'NO',style:'cancel'},{text:'SÍ, CANCELAR',style:'destructive',onPress:()=>setInstructionsEditorOpen(false)}])}>
  <View style={n.editorScreen}>
   <View style={n.editorHeader}><Pressable onPress={()=>setInstructionsEditorOpen(false)} style={n.editorClose}><Text style={n.editorCloseText}>✕</Text></Pressable><Text style={n.editorTitle}>EDICIÓN DE INSTRUCCIONES PARA LOS AGENTES</Text></View>
   <ScrollView contentContainerStyle={n.editorContent}>
    <TextInput value={instructionsDraft} onChangeText={setInstructionsDraft} multiline textAlignVertical="top" style={n.editorInput}/>
    <View style={n.editorButtons}>
     <Pressable onPress={()=>Alert.alert('CANCELAR EDICIÓN','¿Realmente desea cancelar? Cualquier cambio realizado se perderá.',[{text:'NO',style:'cancel'},{text:'SÍ, CANCELAR',style:'destructive',onPress:()=>setInstructionsEditorOpen(false)}])} style={n.editorCancel}><Text style={n.editorCancelText}>CANCELAR</Text></Pressable>
     <Pressable onPress={()=>Alert.alert('CONFIRMAR CAMBIOS','¿Realmente desea confirmar? Esta acción es irreversible.',[{text:'NO',style:'cancel'},{text:'SÍ, CONFIRMAR',onPress:()=>{setInstructions(instructionsDraft);setInstructionsEditorOpen(false);}}])} style={n.editorConfirm}><Text style={n.editorConfirmText}>CONFIRMAR</Text></Pressable>
    </View>
   </ScrollView>
  </View>
 </Modal>
 </>;
}

const n=StyleSheet.create({
 fullscreen:{flex:1,backgroundColor:'#0b0e13'},historyJumpButton:{position:'absolute',right:18,bottom:18,width:48,height:48,borderRadius:24,backgroundColor:'#fff',alignItems:'center',justifyContent:'center',elevation:8},historyJumpText:{color:'#0b0e13',fontSize:30,fontWeight:'900',lineHeight:34},statsPnlRefresh:{marginTop:8,alignSelf:'center',paddingHorizontal:12,paddingVertical:7,borderWidth:1,borderColor:'#3b4350',borderRadius:8},statsPnlRefreshText:{color:'#dce1e9',fontSize:10,fontWeight:'900'},fullscreenFilterOverlay:{position:'absolute',top:58,left:16,right:16,zIndex:50,elevation:50},fullscreenHeader:{minHeight:58,paddingHorizontal:16,flexDirection:'row',alignItems:'center',justifyContent:'space-between',borderBottomWidth:1,borderBottomColor:'#2b323e'},fullscreenTitle:{color:'#fff',fontSize:16,fontWeight:'900',flex:1},fullscreenScroll:{flex:1},fullscreenContent:{padding:16,gap:12,paddingBottom:30},fullscreenQuestionBox:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:13,padding:12,gap:10},fullscreenQuestionInput:{minHeight:90,maxHeight:220,color:'#fff',backgroundColor:'#0f131a',borderWidth:1,borderColor:'#3b4350',borderRadius:9,padding:12,textAlignVertical:'top'},fullscreenButtons:{flexDirection:'row',alignItems:'center',gap:8},panelHeaderToggle:{flex:1,minWidth:0,flexDirection:'row',alignItems:'center',gap:8},historyActions:{flexDirection:'row',alignItems:'center',gap:2},historyIconButton:{width:38,height:38,alignItems:'center',justifyContent:'center'},historyIcon:{color:'#fff',fontSize:20,fontWeight:'900'},fullscreenClose:{width:40,height:40,alignItems:'center',justifyContent:'center'},fullscreenCloseText:{color:'#e05252',fontSize:26,fontWeight:'900'}, content:{padding:16,gap:14,paddingBottom:32},neuralHeader:{minHeight:48,flexDirection:'row',alignItems:'center',justifyContent:'space-between'},headerActions:{flexDirection:'row',alignItems:'center',gap:2},headerButton:{width:38,height:38,alignItems:'center',justifyContent:'center'},headerIcon:{color:'#fff',fontSize:22,fontWeight:'900'},titleRow:{flexDirection:'row',alignItems:'center',gap:10},title:{color:'#fff',fontSize:22,fontWeight:'900'},gear:{width:40,height:40,alignItems:'center',justifyContent:'center'},gearText:{color:'#fff',fontSize:23},
 neuronLogo:{width:32,height:32},
 settingsCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:13,padding:14,gap:10},settingsTitle:{color:'#fff',fontWeight:'900',fontSize:13},settingsSub:{color:'#9da6b5',fontSize:12},analysisCancelButton:{position:'absolute',right:8,bottom:8,width:34,height:34,borderRadius:6,borderWidth:1,borderColor:'#e05252',backgroundColor:'rgba(224,82,82,0.12)',alignItems:'center',justifyContent:'center'},analysisCancelText:{fontSize:18,fontWeight:'900',color:'#e05252'},providerGrid:{flexDirection:'row',flexWrap:'wrap',gap:6},providerSquare:{width:54,height:72,borderRadius:11,borderWidth:2,alignItems:'center',justifyContent:'center',position:'relative',overflow:'hidden'},providerNumber:{position:'absolute',left:5,top:3,color:'#9da6b5',fontSize:10,fontWeight:'900'},providerLogo:{position:'absolute',top:12,width:38,height:38,opacity:.34},providerInitial:{fontSize:23,fontWeight:'900',zIndex:2},providerModelText:{position:'absolute',left:3,right:3,bottom:4,color:'#fff',fontSize:6.5,fontWeight:'900',textAlign:'center',zIndex:3},
 panel:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:13,padding:14,gap:10},panelHeader:{flexDirection:'row',alignItems:'center',gap:8},arrow:{color:'#fff',fontSize:15,width:20},panelTitle:{color:'#fff',fontSize:13,fontWeight:'900',flex:1},historyCount:{color:'#7f8998',fontSize:11,fontWeight:'900'},instructionsReadOnly:{minHeight:120,borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',color:'#dce1e9',padding:12,fontSize:12,lineHeight:18},editInstructionsButton:{width:36,height:36,alignItems:'center',justifyContent:'center'},editInstructionsIcon:{color:'#fff',fontSize:20,fontWeight:'900'},editorScreen:{flex:1,backgroundColor:'#0b0e13'},editorHeader:{minHeight:64,paddingHorizontal:16,flexDirection:'row',alignItems:'center',borderBottomWidth:1,borderBottomColor:'#2b323e',gap:10},editorClose:{width:38,height:38,alignItems:'center',justifyContent:'center'},editorCloseText:{color:'#e05252',fontSize:23,fontWeight:'900'},editorTitle:{color:'#fff',fontSize:15,fontWeight:'900',flex:1},editorContent:{padding:16,gap:14},editorInput:{minHeight:420,borderWidth:1,borderColor:'#3b4350',borderRadius:10,backgroundColor:'#0f131a',color:'#fff',padding:13,fontSize:12,lineHeight:18},editorButtons:{flexDirection:'row',gap:10},editorCancel:{flex:1,minHeight:48,borderWidth:1,borderColor:'#3b4350',borderRadius:9,alignItems:'center',justifyContent:'center',backgroundColor:'#151a22'},editorCancelText:{color:'#dce1e9',fontWeight:'900'},editorConfirm:{flex:1,minHeight:48,borderRadius:9,alignItems:'center',justifyContent:'center',backgroundColor:'#fff'},editorConfirmText:{color:'#0b0e13',fontWeight:'900'},
 empty:{color:'#8f98a8',fontSize:13,paddingVertical:8},message:{backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',borderRadius:10,padding:12,gap:7},messageError:{borderColor:'#e05252'},messageBuy:{borderColor:'#28d17c'},messageSell:{borderColor:'#e05252'},messageWait:{borderColor:'#f0a429'},messageConsensus:{borderColor:'#19c9c3'},messageOperationIgnored:{borderColor:'#f0a429',backgroundColor:'#15120b'},messageOperationOpened:{borderColor:'#28d17c',backgroundColor:'#0d1711'},operationNotice:{color:'#fff',fontSize:13,fontWeight:'900',lineHeight:20},tradeCardBuy:{borderColor:'#28d17c'},tradeCardSell:{borderColor:'#e05252'},tradeTitleBuy:{color:'#28d17c'},tradeTitleSell:{color:'#e05252'},tradeValue:{color:'#fff',fontSize:12,fontWeight:'900'},tradeTpValue:{color:'#28d17c',fontSize:12,fontWeight:'900'},tradeSlValue:{color:'#e05252',fontSize:12,fontWeight:'900'},tradeExpiry:{color:'#9da6b5',fontSize:10,fontWeight:'800',textAlign:'center'},messageHead:{flexDirection:'row',justifyContent:'space-between',gap:8},chatBubble:{backgroundColor:'#10151d',borderWidth:1,borderColor:'#303744',borderRadius:10,padding:10,gap:7},answerBubble:{borderColor:'#263444'},bubbleHead:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},bubbleLabel:{color:'#9da6b5',fontSize:10,fontWeight:'800',flex:1},clip:{color:'#fff',fontSize:18,fontWeight:'900',paddingHorizontal:4},providerName:{color:'#fff',fontSize:12,fontWeight:'900'},latency:{color:'#28d17c',fontSize:11,fontWeight:'900'},question:{color:'#9da6b5',fontSize:12},answer:{color:'#fff',fontSize:13,lineHeight:19},
 filterPanel:{borderWidth:1,borderColor:'#3b4350',borderRadius:10,backgroundColor:'#10151d',padding:10,gap:9},
 filterTitle:{color:'#fff',fontSize:12,fontWeight:'900'},
 filterSection:{color:'#9da6b5',fontSize:10,fontWeight:'900',marginTop:2},
 filterRow:{flexDirection:'row',flexWrap:'wrap',gap:7},
 filterChip:{minHeight:34,borderWidth:1,borderColor:'#4a5362',borderRadius:8,backgroundColor:'#151a22',paddingHorizontal:11,alignItems:'center',justifyContent:'center',flexDirection:'row',gap:5},
 filterChipSmall:{width:42,paddingHorizontal:0},filterChipSignal:{minWidth:58,paddingHorizontal:10},filterChipSignalText:{textAlign:'center',width:'100%'},
 filterChipTimeframe:{width:47,paddingHorizontal:0},
 filterChipTimeframeText:{width:47,textAlign:'left',paddingLeft:10},
 filterChipProvider:{minWidth:42},
 filterProviderIcon:{width:18,height:18},
 filterChipActive:{borderColor:'#28d17c',backgroundColor:'rgba(40,209,124,0.14)'},
 filterChipText:{color:'#9da6b5',fontSize:11,fontWeight:'900'},
 filterChipTextActive:{color:'#28d17c'},
 clearFilterButton:{minHeight:36,borderWidth:1,borderColor:'#3b4350',borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a',marginTop:2},
 clearFilterText:{color:'#dce1e9',fontSize:10,fontWeight:'900'},
 copyAllButton:{minHeight:44,borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',flexDirection:'row',alignItems:'center',justifyContent:'center',gap:8},operationActions:{gap:8,marginTop:2},historySecondaryButton:{minHeight:48,borderWidth:1,borderColor:'#3b4350',borderRadius:10,backgroundColor:'#151a22',paddingHorizontal:13,flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:10},historySecondaryText:{color:'#fff',fontSize:11,fontWeight:'900',flex:1},historySecondaryCount:{color:'#28d17c',fontSize:11,fontWeight:'900'},operationCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#303744',borderRadius:12,padding:12,gap:9},operationHead:{flexDirection:'row',alignItems:'center',gap:8},operationSignal:{fontSize:13,fontWeight:'900',flex:1},operationPair:{color:'#fff',fontSize:12,fontWeight:'900'},operationMeta:{color:'#9da6b5',fontSize:10},operationConsensusRow:{gap:5},operationConsensusLabel:{color:'#9da6b5',fontSize:9,fontWeight:'900'},operationBars:{flexDirection:'row',gap:3,minHeight:12},operationBar:{height:10,width:12,borderRadius:2},operationBarGood:{backgroundColor:'#28d17c'},operationBarOther:{backgroundColor:'#596170'},operationFields:{flexDirection:'row',flexWrap:'wrap',gap:8},operationField:{flex:1,minWidth:92,backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',borderRadius:8,padding:8,gap:3},operationLabel:{color:'#8f98a8',fontSize:8,fontWeight:'900'},operationValue:{color:'#fff',fontSize:12,fontWeight:'900'},operationTp:{color:'#28d17c',fontSize:12,fontWeight:'900'},operationSl:{color:'#e05252',fontSize:12,fontWeight:'900'},operationOutcomeRow:{flexDirection:'row',gap:8},operationOutcomeButton:{flex:1,minHeight:42,borderWidth:1,borderColor:'#3b4350',borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a'},operationTpSelected:{borderColor:'#28d17c',backgroundColor:'rgba(40,209,124,0.14)'},operationSlSelected:{borderColor:'#e05252',backgroundColor:'rgba(224,82,82,0.14)'},operationTpText:{color:'#28d17c',fontWeight:'900',fontSize:11},operationSlText:{color:'#e05252',fontWeight:'900',fontSize:11},operationDuration:{color:'#dce1e9',fontSize:10,fontWeight:'800',textAlign:'center'},statsSummary:{flexDirection:'row',flexWrap:'wrap',gap:8},statsBox:{flex:1,minWidth:95,borderWidth:1,borderColor:'#303744',borderRadius:9,backgroundColor:'#0f131a',padding:9,gap:4},statsValue:{color:'#fff',fontSize:16,fontWeight:'900'},statsLabel:{color:'#8f98a8',fontSize:8,fontWeight:'900'},statsFilterRow:{flexDirection:'row',gap:6,flexWrap:'wrap'},statsFilter:{minHeight:34,borderWidth:1,borderColor:'#3b4350',borderRadius:8,backgroundColor:'#151a22',paddingHorizontal:10,alignItems:'center',justifyContent:'center'},statsFilterActive:{borderColor:'#28d17c',backgroundColor:'rgba(40,209,124,0.12)'},statsFilterText:{color:'#9da6b5',fontSize:10,fontWeight:'900'},statsFilterTextActive:{color:'#28d17c'},statsChartWrap:{borderWidth:1,borderColor:'#303744',borderRadius:10,backgroundColor:'#0f131a',padding:10,gap:5},statsChart:{height:220,position:'relative'},statsAxis:{position:'absolute',left:0,right:0,top:109,height:1,backgroundColor:'#596170'},statsChartLabelTop:{position:'absolute',left:5,top:4,color:'#28d17c',fontSize:8,fontWeight:'900'},statsChartLabelBottom:{position:'absolute',left:5,bottom:4,color:'#e05252',fontSize:8,fontWeight:'900'},statsModelRow:{borderWidth:1,borderColor:'#303744',borderRadius:9,backgroundColor:'#0f131a',padding:10,gap:7},statsModelHead:{flexDirection:'row',alignItems:'center',gap:7},statsModelName:{color:'#fff',fontSize:11,fontWeight:'900',flex:1},statsModelProvider:{color:'#8f98a8',fontSize:9,fontWeight:'900'},statsModelStats:{color:'#dce1e9',fontSize:10,lineHeight:16},statsScroll:{flex:1},modalBody:{padding:12,gap:10},modalHeader:{minHeight:48,paddingHorizontal:14,flexDirection:'row',alignItems:'center',borderBottomWidth:1,borderBottomColor:'#303744'},modalHeaderTitle:{color:'#fff',fontSize:14,fontWeight:'900',flex:1},modalClose:{width:36,height:36,alignItems:'center',justifyContent:'center'},modalCloseText:{color:'#e05252',fontSize:24,fontWeight:'900'},modalEmpty:{color:'#8f98a8',fontSize:12,padding:10},copyAllIcon:{color:'#fff',fontSize:18,fontWeight:'900'},copyAllText:{color:'#fff',fontSize:11,fontWeight:'900'},
 questionBox:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:13,padding:12,gap:10},questionActions:{flexDirection:'row',alignItems:'stretch',gap:7},analysisTitleRow:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},ideaButton:{width:48,height:38,borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',alignItems:'center',justifyContent:'center'},ideaIcon:{fontSize:22},suggestionsCard:{borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',overflow:'hidden'},suggestionRow:{minHeight:44,borderBottomWidth:1,borderBottomColor:'#252c37',flexDirection:'row',alignItems:'center',paddingHorizontal:10,gap:10},suggestionNumber:{color:'#28d17c',fontSize:11,fontWeight:'900',width:18,textAlign:'center'},suggestionText:{color:'#fff',fontSize:12,flex:1,lineHeight:17},importSelector:{minHeight:48,borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',paddingHorizontal:12,flexDirection:'row',alignItems:'center',justifyContent:'space-between'},importSelectorLoaded:{borderColor:'#28d17c',backgroundColor:'rgba(40,209,124,0.10)'},importSelectorLoading:{borderColor:'#f0a429',backgroundColor:'rgba(240,164,41,0.10)'},importSelected:{color:'#fff',fontSize:12,fontWeight:'800',flex:1},importSelectedLoaded:{color:'#28d17c'},importSelectedLoading:{color:'#f0a429'},importArrow:{color:'#fff',fontSize:24},importArrowLoaded:{color:'#e05252'},importOptions:{maxHeight:300},importOptionsContent:{gap:6,paddingVertical:2},popupBackdrop:{flex:1,backgroundColor:'rgba(0,0,0,0.72)',alignItems:'center',justifyContent:'center',padding:18},popupCard:{width:'100%',maxHeight:'82%',backgroundColor:'#151a22',borderWidth:1,borderColor:'#3b4350',borderRadius:13,padding:12,gap:10},popupHeader:{minHeight:40,flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},popupTitle:{color:'#fff',fontSize:13,fontWeight:'900',flex:1},popupClose:{width:40,height:40,alignItems:'center',justifyContent:'center'},popupCloseText:{color:'#e05252',fontSize:25,fontWeight:'900'},popupScroll:{maxHeight:480},popupContent:{gap:6,paddingBottom:2},importTableHeader:{minHeight:32,flexDirection:'row',alignItems:'center',paddingHorizontal:10,gap:6},importHeaderPair:{color:'#8f98a8',fontSize:9,fontWeight:'900',flex:1},importHeaderTf:{color:'#8f98a8',fontSize:9,fontWeight:'900',width:54,textAlign:'center'},importHeaderCount:{color:'#8f98a8',fontSize:9,fontWeight:'900',width:86,textAlign:'right'},importOption:{minHeight:44,borderWidth:1,borderColor:'#303744',borderRadius:9,backgroundColor:'#0f131a',paddingHorizontal:10,flexDirection:'row',alignItems:'center',gap:6},importOptionPair:{color:'#fff',fontWeight:'900',flex:1},importOptionTf:{color:'#f0a429',fontWeight:'900',width:54,textAlign:'center'},importOptionMeta:{color:'#9da6b5',fontSize:10,width:86,textAlign:'right'},queueConfirmButton:{minHeight:46,borderRadius:9,backgroundColor:'#fff',alignItems:'center',justifyContent:'center',marginTop:2},queueConfirmText:{color:'#0b0e13',fontSize:11,fontWeight:'900'},importOptionSelected:{borderColor:'#28d17c',backgroundColor:'rgba(40,209,124,0.10)'},questionInputContainer:{width:'100%'},questionInput:{minHeight:70,maxHeight:180,width:'100%',color:'#fff',backgroundColor:'#0f131a',borderWidth:1,borderColor:'#3b4350',borderRadius:9,padding:12,textAlignVertical:'top'},askButton:{width:92,minHeight:48,borderRadius:9,backgroundColor:'#fff',alignItems:'center',justifyContent:'center',paddingHorizontal:6},askButtonFull:{width:'100%'},askText:{color:'#0b0e13',fontWeight:'900',fontSize:10,letterSpacing:-0.2,textAlign:'center'},
 importRow:{minHeight:48,borderWidth:1,borderColor:'#303744',borderRadius:9,backgroundColor:'#0f131a',paddingLeft:12,flexDirection:'row',alignItems:'center',gap:4},importRowMain:{flex:1,minHeight:48,flexDirection:'row',alignItems:'center',gap:8},importStatus:{fontSize:10,fontWeight:'900',minWidth:48,textAlign:'center'},importStatusOk:{color:'#28d17c'},importStatusPartial:{color:'#f0b429'},refreshImportButton:{width:46,height:46,alignItems:'center',justifyContent:'center'},refreshImportIcon:{color:'#6d7480',fontSize:22,fontWeight:'900'},refreshImportLoading:{color:'#f0a429'},refreshImportSuccess:{color:'#28d17c'},importRowSelected:{borderColor:'#f0b429'},importPair:{color:'#fff',fontWeight:'900',flex:1},importTf:{color:'#f0b429',fontWeight:'900'},importMeta:{color:'#9da6b5',fontSize:11},tradeCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#19c9c3',borderRadius:13,padding:12,gap:10},tradeHeader:{flexDirection:'row',alignItems:'center',gap:8},tradeTitle:{color:'#19c9c3',fontSize:13,fontWeight:'900',flex:1},tradePair:{color:'#fff',fontSize:12,fontWeight:'900'},confidenceRow:{gap:6},confidenceLabel:{color:'#9da6b5',fontSize:10,fontWeight:'900'},confidenceBars:{flexDirection:'row',alignItems:'center',gap:3,minHeight:12},confidenceBar:{width:12,height:10,borderRadius:2},confidenceGreen:{backgroundColor:'#28d17c'},confidenceOrange:{backgroundColor:'#f0a429'},confidenceValue:{color:'#fff',fontSize:11,fontWeight:'900'},tradeFields:{flexDirection:'row',flexWrap:'wrap',gap:8},tradeField:{flex:1,minWidth:110,gap:4},tradeLabel:{color:'#9da6b5',fontSize:9,fontWeight:'900'},tradeInput:{minHeight:42,borderWidth:1,borderColor:'#3b4350',borderRadius:8,backgroundColor:'#0f131a',color:'#fff',paddingHorizontal:10,fontSize:12},tradeButtons:{flexDirection:'row',gap:8},tradeIgnore:{flex:1,minHeight:44,borderWidth:1,borderColor:'#3b4350',borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a'},tradeIgnoreText:{color:'#dce1e9',fontWeight:'900',fontSize:11},tradeCancel:{flex:1,minHeight:44,borderWidth:1,borderColor:'#3b4350',borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a'},tradeCancelText:{color:'#dce1e9',fontWeight:'900',fontSize:11},tradeConfirm:{flex:1,minHeight:44,borderRadius:8,alignItems:'center',justifyContent:'center',backgroundColor:'#fff'},tradeConfirmText:{color:'#0b0e13',fontWeight:'900',fontSize:11},detailBox:{borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#10151d',padding:12,gap:6},detailHeader:{flexDirection:'row',alignItems:'center'},close:{color:'#e05252',fontSize:25,fontWeight:'900'},detail:{color:'#dce1e9',fontSize:13,lineHeight:19}
});