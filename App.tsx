import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Image, PermissionsAndroid, Platform, Linking, Pressable, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, View, type TextStyle } from 'react-native';
import { connectToExness, getAccountSnapshot, getTradingHistory, openExnessAccountStream, modifyActiveOrder, createPositionSltp, cancelActiveOrder, closePosition, getAvailableInstruments, getInstrumentConditions, openExnessTickStream, openMarketPosition, placeLimitOrder, type Credentials, type TradingHistoryData, type ExnessInstrumentConditions, type ExnessTick } from './src/exness';
import { loadCredentials, saveCredentials } from './src/storage';
import { BUILD_INFO } from './src/buildInfo';
import { BUILD_HISTORY_FALLBACK } from './src/buildHistory';
import { askGroq, validateGroqApiKey, GROQ_TEXT_MODELS, DEFAULT_GROQ_MODEL } from './src/groq';
import { askGemini, validateGeminiApiKey, GEMINI_TEXT_MODELS, GEMINI_MODEL } from './src/gemini';
import { askNvidia, validateNvidiaApiKey, NVIDIA_TEXT_MODELS, DEFAULT_NVIDIA_MODEL } from './src/nvidia';
import { askCloudflare, validateCloudflareCredentials, CLOUDFLARE_TEXT_MODELS, DEFAULT_CLOUDFLARE_MODEL } from './src/cloudflare';
import { askOpenRouter, validateOpenRouterApiKey, OPENROUTER_TEXT_MODELS, DEFAULT_OPENROUTER_MODEL } from './src/openrouter';
import MarketDataScreen from './src/MarketDataScreen';
import NeuralScreen, { type NeuralProvider, type NeuralRunner } from './src/NeuralScreen';
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import * as SecureStore from 'expo-secure-store';

const CURRENCY_FLAGS: Record<string,string> = {
USD:'🇺🇸',EUR:'🇪🇺',GBP:'🇬🇧',JPY:'🇯🇵',AUD:'🇦🇺',NZD:'🇳🇿',CAD:'🇨🇦',CHF:'🇨🇭',CNY:'🇨🇳',CNH:'🇨🇳',HKD:'🇭🇰',SGD:'🇸🇬',SEK:'🇸🇪',NOK:'🇳🇴',DKK:'🇩🇰',MXN:'🇲🇽',ZAR:'🇿🇦',TRY:'🇹🇷',PLN:'🇵🇱',RUB:'🇷🇺',INR:'🇮🇳',KRW:'🇰🇷',BRL:'🇧🇷',THB:'🇹🇭',HUF:'🇭🇺',CZK:'🇨🇿',ILS:'🇮🇱',AED:'🇦🇪',SAR:'🇸🇦',TWD:'🇹🇼'
};
const CRYPTO_MARKS: Record<string,string> = {
BTC:'₿',ETH:'Ξ',BNB:'◆',XRP:'XRP',SOL:'◎',ADA:'₳',DOGE:'Ð',LTC:'Ł',DOT:'●',AVAX:'▲',LINK:'⬡',BCH:'₿',TRX:'TRX',TON:'TON',XLM:'✦',UNI:'U',ATOM:'⚛',ETC:'Ξ',NEAR:'N',SUI:'S',USDT:'₮',USDC:'＄',DAI:'◈'
};
function pairAssets(instrument:string): Array<{key:string;mark:string;crypto:boolean}> {
 const symbol=instrument.toUpperCase().replace(/[^A-Z0-9]/g,'');
 const cryptoCodes=Object.keys(CRYPTO_MARKS).sort((a,b)=>b.length-a.length);
 const currencyCodes=Object.keys(CURRENCY_FLAGS).sort((a,b)=>b.length-a.length);
 const base=cryptoCodes.find(code=>symbol.startsWith(code));
 if(base) {
  const remainder=symbol.slice(base.length);
  const cryptoQuote=cryptoCodes.find(code=>remainder.startsWith(code));
  if(cryptoQuote) return [{key:base,mark:CRYPTO_MARKS[base],crypto:true},{key:cryptoQuote,mark:CRYPTO_MARKS[cryptoQuote],crypto:true}];
  const currencyQuote=currencyCodes.find(code=>remainder.startsWith(code));
  return [{key:base,mark:CRYPTO_MARKS[base],crypto:true},...(currencyQuote?[{key:currencyQuote,mark:CURRENCY_FLAGS[currencyQuote],crypto:false}]:[])];
 }
 if(symbol.length>=6) {
  const baseCurrency=symbol.slice(0,3);
  const remainder=symbol.slice(3);
  const quoteCurrency=currencyCodes.find(code=>remainder.startsWith(code));
  if(CURRENCY_FLAGS[baseCurrency]&&quoteCurrency) return [{key:baseCurrency,mark:CURRENCY_FLAGS[baseCurrency],crypto:false},{key:quoteCurrency,mark:CURRENCY_FLAGS[quoteCurrency],crypto:false}];
 }
 return [];
}
function PairIdentity({instrument}:{instrument:string}) {
 const assets=pairAssets(instrument);
 return <View style={s.pairIdentity}>
  <Text style={s.historyPair}>{instrument}</Text>
  {assets.length>0&&<View style={s.pairIcons}>{assets.map(asset=><View key={asset.key} style={[s.pairIcon,asset.crypto&&s.cryptoIcon]}><Text style={asset.crypto?s.cryptoMark:s.flagMark}>{asset.mark}</Text></View>)}</View>}
 </View>;
}

const RELEASES_URL = 'https://github.com/Tinchodoko/tinchodoko-ai-assistant/releases';
const LATEST_RELEASE_API = 'https://api.github.com/repos/Tinchodoko/tinchodoko-ai-assistant/releases/latest';
const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/Tinchodoko/tinchodoko-ai-assistant/main/update.json';
type Screen = 'connection' | 'profile' | 'positions' | 'market' | 'history' | 'neural' | 'app';
type AiProvider = 'groq' | 'gemini' | 'nvidia' | 'cloudflare' | 'openrouter';
type ExtraProviderCard = { id:string; provider:AiProvider; model:string; apiKeyId:string; apiKey:string; accountId:string; apiKeyVisible:boolean; question:string; answer:string; busy:boolean };
type ApiKeyEntry = { id:string; apiKey:string; accountId:string; visible:boolean };
type TradeAction = {
  kind: 'edit' | 'close';
  target: 'position' | 'order';
  targetId: string;
  field?: 'price' | 'stop_loss_price' | 'take_profit_price';
  previous?: string;
  value?: string;
  otherField?: 'stop_loss_price' | 'take_profit_price';
  otherValue?: string;
  instrument?: string;
  positionId?: string;
  createSltp?: boolean;
  pnl?: number | null;
  basePrice?: number;
};

function formatSpread(instrument:string, bid:number, ask:number, digits:number):string {
  const spread=Math.abs(ask-bid);
  const kind=classifyExnessInstrument(instrument);
  if(kind==='Forex') {
    const normalized=instrument.toUpperCase().replace(/[^A-Z0-9]/g,'');
    const quote=normalized.length>=6 ? normalized.slice(3,6) : '';
    const pipSize=quote==='JPY' ? 0.01 : 0.0001;
    const pips=spread/pipSize;
    return `${pips.toFixed(1)} pips`;
  }
  if(kind==='Crypto') return `${spread.toFixed(Math.max(2,digits))} USD`;
  if(kind==='Indices') return `${spread.toFixed(Math.max(1,digits))} puntos`;
  return spread.toFixed(Math.max(2,digits));
}

function classifyExnessInstrument(symbol:string):'Crypto'|'Forex'|'Indices'|'ETC' {
  const value=symbol.toUpperCase().replace(/[^A-Z0-9]/g,'');
  const currencies=['USD','EUR','GBP','JPY','AUD','NZD','CAD','CHF','CNH','CNY','HKD','SGD','SEK','NOK','DKK','MXN','ZAR','TRY','PLN','INR','KRW','BRL','THB','HUF','CZK','ILS','AED','SAR'];
  const crypto=['BTC','ETH','BNB','XRP','SOL','ADA','DOGE','LTC','DOT','AVAX','LINK','BCH','TRX','TON','XLM','UNI','ATOM','ETC','NEAR','SUI','USDT','USDC','DAI'];
  if(crypto.some(code=>value.startsWith(code)))return 'Crypto';
  if(value.length===6&&currencies.includes(value.slice(0,3))&&currencies.includes(value.slice(3,6)))return 'Forex';
  if(/^(US30|US500|USTEC|NAS100|SPX500|DE30|GER40|UK100|JP225|HK50|AUS200|EU50|FR40|STOXX50)/.test(value))return 'Indices';
  return 'ETC';
}

function dateText(d: Date | null) {
  if (!d) return '--/--/---- --:--:--';
  const p = (n:number) => String(n).padStart(2,'0');
  return `${p(d.getDate())}/${p(d.getMonth()+1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function releaseBuildNumber(tag:string) {
  const match=tag.trim().match(/^v?(\d+)$/i);
  return match ? Number(match[1]) : 0;
}

async function cleanupInstalledUpdateApks() {
  const directory=FileSystem.cacheDirectory;
  if (!directory) return;
  try {
    const installedBuild=Number(BUILD_INFO.build);
    const entries=await FileSystem.readDirectoryAsync(directory);
    for (const name of entries) {
      const match=name.match(/^tinchodoko-update-v(\d+)\.apk$/i);
      if (match && Number(match[1]) <= installedBuild) {
        await FileSystem.deleteAsync(directory+name,{idempotent:true});
      }
    }
  } catch {
    // Cleanup is best-effort; it must never prevent the app from starting.
  }
}

export default function App() {
  const [screen,setScreen]=useState<Screen>('connection');
  const [c,setC]=useState<Credentials>({gatewayUrl:'https://api.exness.com',apiKey:'',secret:'',accountId:''});
  const [apiVisible,setApiVisible]=useState(false);
  const [secretVisible,setSecretVisible]=useState(false);
  const [status,setStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [balance,setBalance]=useState<string>('—');
  const [equity,setEquity]=useState<string>('—');
  const [usedMargin,setUsedMargin]=useState<string>('—');
  const [accessPoint,setAccessPoint]=useState('');
  const [last,setLast]=useState<Date|null>(null);
  const [busy,setBusy]=useState(false);
  const [groqApiKey,setGroqApiKey]=useState('');
  const [groqApiVisible,setGroqApiVisible]=useState(false);
  const [groqStatus,setGroqStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [groqBusy,setGroqBusy]=useState(false);
  const [groqQuestion,setGroqQuestion]=useState('');
  const [groqAnswer,setGroqAnswer]=useState('');
  const [groqModel,setGroqModel]=useState<string>(DEFAULT_GROQ_MODEL);
  const [groqModelMenu,setGroqModelMenu]=useState(false);
  const [geminiApiKey,setGeminiApiKey]=useState('');
  const [geminiApiVisible,setGeminiApiVisible]=useState(false);
  const [geminiStatus,setGeminiStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [geminiBusy,setGeminiBusy]=useState(false);
  const [geminiQuestion,setGeminiQuestion]=useState('');
  const [geminiAnswer,setGeminiAnswer]=useState('');
  const [geminiModel,setGeminiModel]=useState<string>(GEMINI_MODEL);
  const [geminiModelMenu,setGeminiModelMenu]=useState(false);
  const [nvidiaApiKey,setNvidiaApiKey]=useState('');
  const [nvidiaApiVisible,setNvidiaApiVisible]=useState(false);
  const [nvidiaStatus,setNvidiaStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [nvidiaBusy,setNvidiaBusy]=useState(false);
  const [nvidiaQuestion,setNvidiaQuestion]=useState('');
  const [nvidiaAnswer,setNvidiaAnswer]=useState('');
  const [nvidiaModel,setNvidiaModel]=useState<string>(DEFAULT_NVIDIA_MODEL);
  const [nvidiaModelMenu,setNvidiaModelMenu]=useState(false);
  const [cloudflareApiToken,setCloudflareApiToken]=useState('');
  const [cloudflareAccountId,setCloudflareAccountId]=useState('');
  const [cloudflareApiVisible,setCloudflareApiVisible]=useState(false);
  const [cloudflareStatus,setCloudflareStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [cloudflareBusy,setCloudflareBusy]=useState(false);
  const [cloudflareQuestion,setCloudflareQuestion]=useState('');
  const [cloudflareAnswer,setCloudflareAnswer]=useState('');
  const [cloudflareModel,setCloudflareModel]=useState<string>(DEFAULT_CLOUDFLARE_MODEL);
  const [cloudflareModelMenu,setCloudflareModelMenu]=useState(false);
  const [openrouterApiKey,setOpenrouterApiKey]=useState('');
  const [openrouterApiVisible,setOpenrouterApiVisible]=useState(false);
  const [openrouterStatus,setOpenrouterStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [openrouterBusy,setOpenrouterBusy]=useState(false);
  const [openrouterQuestion,setOpenrouterQuestion]=useState('');
  const [openrouterAnswer,setOpenrouterAnswer]=useState('');
  const [openrouterModel,setOpenrouterModel]=useState<string>(DEFAULT_OPENROUTER_MODEL);
  const [openrouterModelMenu,setOpenrouterModelMenu]=useState(false);
  const [extraProviderCards,setExtraProviderCards]=useState<ExtraProviderCard[]>([]);
  const [extraProvidersLoaded,setExtraProvidersLoaded]=useState(false);
  const [apiKeys,setApiKeys]=useState<Record<AiProvider,ApiKeyEntry[]>>({groq:[{id:'api-1',apiKey:'',accountId:'',visible:false}],gemini:[{id:'api-1',apiKey:'',accountId:'',visible:false}],nvidia:[{id:'api-1',apiKey:'',accountId:'',visible:false}],cloudflare:[{id:'api-1',apiKey:'',accountId:'',visible:false}],openrouter:[{id:'api-1',apiKey:'',accountId:'',visible:false}]});
  const [apiKeysLoaded,setApiKeysLoaded]=useState(false);
  const [apiKeysSettingsOpen,setApiKeysSettingsOpen]=useState(false);
  const [assistantSettingsOpen,setAssistantSettingsOpen]=useState(false);
  const [autoOperationEnabled,setAutoOperationEnabled]=useState(false);
  const [autoOperationAccountId,setAutoOperationAccountId]=useState('');
  const [autoOperationLoaded,setAutoOperationLoaded]=useState(false);
  const [selectedApiByProvider,setSelectedApiByProvider]=useState<Record<AiProvider,string|null>>({groq:'api-1',gemini:'api-1',nvidia:'api-1',cloudflare:'api-1',openrouter:'api-1'});
  const [providerPickerOpen,setProviderPickerOpen]=useState(false);
  const [providerSettingsOpen,setProviderSettingsOpen]=useState(false);
  const [collapsedProviderCards,setCollapsedProviderCards]=useState<Record<string,boolean>>({});
  const [extraProviderMenuId,setExtraProviderMenuId]=useState<string|null>(null);
  const [neuralScreenKey,setNeuralScreenKey]=useState(0);
  const [,setStreamStatus]=useState<'off'|'connecting'|'connected'|'disconnected'|'error'>('off');
  const [autoRefresh,setAutoRefresh]=useState(false);
  const autoRefreshRef=useRef(false);
  const [intervalUnit,setIntervalUnit]=useState<'seconds'|'minutes'>('seconds');
  const [intervalValue,setIntervalValue]=useState(5);
  const [appliedIntervalUnit,setAppliedIntervalUnit]=useState<'seconds'|'minutes'>('seconds');
  const [appliedIntervalValue,setAppliedIntervalValue]=useState(5);
  const [intervalMenu,setIntervalMenu]=useState(false);
  const [sliderWidth,setSliderWidth]=useState(1);
  const [sliderLeft,setSliderLeft]=useState(0);
  const sliderTrackRef=useRef<View>(null);
  const [savingInterval,setSavingInterval]=useState(false);
  const [latestVersion,setLatestVersion]=useState<string|null>(null);
  const [latestBuild,setLatestBuild]=useState<number|null>(null);
  const [latestApkUrl,setLatestApkUrl]=useState<string|null>(null);
  const [checkingUpdate,setCheckingUpdate]=useState(false);
  const [downloadingUpdate,setDownloadingUpdate]=useState(false);
  const [historyData,setHistoryData]=useState<TradingHistoryData|null>(null);
  const [historyMode,setHistoryMode]=useState<'active'|'past'>('active');
  const [historyPair,setHistoryPair]=useState('*');
  const [historyMenuOpen,setHistoryMenuOpen]=useState(false);
  const [positionsExpanded,setPositionsExpanded]=useState(true);
  const [pendingExpanded,setPendingExpanded]=useState(true);
  const [buyOrdersExpanded,setBuyOrdersExpanded]=useState(true);
  const [sellOrdersExpanded,setSellOrdersExpanded]=useState(true);
  const [cancelledOrdersExpanded,setCancelledOrdersExpanded]=useState(true);
  const [buildRuns,setBuildRuns]=useState<Array<{run_number:number;conclusion:string|null;status:string;display_title:string}>>([]);
  const [buildRunsLoading,setBuildRunsLoading]=useState(true);
  const [buildFilters,setBuildFilters]=useState({cancelled:true,failed:true,success:true});
  const swipeStart=useRef<{x:number;y:number}|null>(null);
  const [historyLoading,setHistoryLoading]=useState(false);
  const historyLoadingRef=useRef(false);
  const [historyError,setHistoryError]=useState('');
  const [historyAutoRefresh,setHistoryAutoRefresh]=useState(false);
  const historyAutoRefreshRef=useRef(false);
  const [historyIntervalUnit,setHistoryIntervalUnit]=useState<'seconds'|'minutes'>('seconds');
  const [historyIntervalValue,setHistoryIntervalValue]=useState(5);
  const [appliedHistoryIntervalUnit,setAppliedHistoryIntervalUnit]=useState<'seconds'|'minutes'>('seconds');
  const [appliedHistoryIntervalValue,setAppliedHistoryIntervalValue]=useState(5);
  const [historyIntervalMenu,setHistoryIntervalMenu]=useState(false);
  const [historySliderWidth,setHistorySliderWidth]=useState(1);
  const [historySliderLeft,setHistorySliderLeft]=useState(0);
  const historySliderTrackRef=useRef<View>(null);
  const [historySavingInterval,setHistorySavingInterval]=useState(false);
  const [historyLastSync,setHistoryLastSync]=useState<Date|null>(null);
  const [historyStatus,setHistoryStatus]=useState<'offline'|'online'>('offline');
  const [tradeAction,setTradeAction]=useState<TradeAction|null>(null);
  const [tradeConfirm,setTradeConfirm]=useState<TradeAction|null>(null);
  const [tradeBusy,setTradeBusy]=useState(false);
  const [positionCategory,setPositionCategory]=useState<'Crypto'|'Forex'|'Favorites'>('Forex');
  const [favoriteInstruments,setFavoriteInstruments]=useState<string[]>([]);
  const [appActiveTick,setAppActiveTick]=useState(0);
  const [appIsActive,setAppIsActive]=useState(AppState.currentState==='active');
  const [marketVolumeSliderWidth,setMarketVolumeSliderWidth]=useState(1);
  const [marketVolumeSliderLeft,setMarketVolumeSliderLeft]=useState(0);
  const marketVolumeSliderRef=useRef<View>(null);
  const [limitVolumeSliderWidth,setLimitVolumeSliderWidth]=useState(1);
  const [limitVolumeSliderLeft,setLimitVolumeSliderLeft]=useState(0);
  const limitVolumeSliderRef=useRef<View>(null);
  const [instrumentList,setInstrumentList]=useState<string[]>([]);
  const [selectedInstrument,setSelectedInstrument]=useState('');
  const [instrumentCategoryMenu,setInstrumentCategoryMenu]=useState(false);
  const [instrumentMenuOpen,setInstrumentMenuOpen]=useState(false);
  const [instrumentLoading,setInstrumentLoading]=useState(false);
  const [instrumentError,setInstrumentError]=useState('');
  const [instrumentConditions,setInstrumentConditions]=useState<ExnessInstrumentConditions|null>(null);
  const [tick,setTick]=useState<ExnessTick|null>(null);
  const [tickStatus,setTickStatus]=useState<'offline'|'online'|'connecting'>('offline');
  const [positionsLastSync,setPositionsLastSync]=useState<Date|null>(null);
  const [positionsAutoRefresh,setPositionsAutoRefresh]=useState(false);
  const [positionsInterval,setPositionsInterval]=useState(5);
  const [positionsAppliedInterval,setPositionsAppliedInterval]=useState(5);
  const [positionsIntervalMenu,setPositionsIntervalMenu]=useState(false);
  const [positionsSavingInterval,setPositionsSavingInterval]=useState(false);
  const [marketDirection,setMarketDirection]=useState<'buy'|'sell'>('buy');
  const [marketVolume,setMarketVolume]=useState('0.01');
  const [marketTakeProfit,setMarketTakeProfit]=useState('');
  const [marketStopLoss,setMarketStopLoss]=useState('');
  const [limitDirection,setLimitDirection]=useState<'buy'|'sell'>('buy');
  const [limitVolume,setLimitVolume]=useState('0.01');
  const [limitEntryPrice,setLimitEntryPrice]=useState('');
  const [limitTakeProfit,setLimitTakeProfit]=useState('');
  const [orderPanel,setOrderPanel]=useState<'market'|'limit'>('market');
  const [limitStopLoss,setLimitStopLoss]=useState('');
  const [positionSubmitting,setPositionSubmitting]=useState(false);
  const tickSocketRef=useRef<WebSocket|null>(null);

  useEffect(()=>{SecureStore.getItemAsync('tinchodoko.ai.autoOperation.v1').then(raw=>{try{const saved=JSON.parse(raw??'null');if(saved?.enabled===true&&typeof saved.accountId==='string'&&saved.accountId){setAutoOperationEnabled(true);setAutoOperationAccountId(saved.accountId);}}catch{}finally{setAutoOperationLoaded(true);}}).catch(()=>setAutoOperationLoaded(true));},[]);
  useEffect(()=>{if(!autoOperationLoaded||!autoOperationEnabled||!c.accountId||!autoOperationAccountId)return;if(c.accountId!==autoOperationAccountId){setAutoOperationEnabled(false);setAutoOperationAccountId('');void SecureStore.setItemAsync('tinchodoko.ai.autoOperation.v1',JSON.stringify({enabled:false,accountId:''})).catch(()=>{});Alert.alert('OPERACION AUTOMATICA DESACTIVADA','La cuenta Exness conectada cambió. Volvé a confirmar que la cuenta actual es DEMO para habilitar la apertura automática.');}},[autoOperationLoaded,autoOperationEnabled,autoOperationAccountId,c.accountId]);

  useEffect(()=>{
    if (Platform.OS==='android' && Platform.Version>=33) {
      PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(()=>{});
    }
    loadCredentials().then(saved=>{
      if (!saved || !saved.apiKey.trim() || !saved.secret.trim() || !/^\d+$/.test(saved.accountId.trim()) || !saved.gatewayUrl.trim()) return;
      setC(saved);
      void connect(saved, true);
    }).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.groq.apiKey').then(raw=>{if(raw){setGroqApiKey(raw);setGroqStatus('online');}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.groq.model').then(raw=>{
      if (raw && GROQ_TEXT_MODELS.some(model=>model.id===raw)) setGroqModel(raw);
    }).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.gemini.apiKey').then(raw=>{if(raw){setGeminiApiKey(raw);setGeminiStatus('online');}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.gemini.model').then(raw=>{if(raw && GEMINI_TEXT_MODELS.some(model=>model.id===raw)) setGeminiModel(raw);}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.nvidia.apiKey').then(raw=>{if(raw){setNvidiaApiKey(raw);setNvidiaStatus('online');}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.nvidia.model').then(raw=>{if(raw && NVIDIA_TEXT_MODELS.some(model=>model.id===raw)) setNvidiaModel(raw);}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.cloudflare.apiToken').then(raw=>{if(raw){setCloudflareApiToken(raw);setCloudflareStatus('online');}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.cloudflare.accountId').then(raw=>{if(raw)setCloudflareAccountId(raw);}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.cloudflare.model').then(raw=>{if(raw && CLOUDFLARE_TEXT_MODELS.some(model=>model.id===raw)) setCloudflareModel(raw);}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.openrouter.apiKey').then(raw=>{if(raw){setOpenrouterApiKey(raw);setOpenrouterStatus('online');}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.openrouter.model').then(raw=>{if(raw && OPENROUTER_TEXT_MODELS.some(model=>model.id===raw)) setOpenrouterModel(raw);}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.ai.extraProviders').then(raw=>{try{const saved=JSON.parse(raw??'[]');if(Array.isArray(saved))setExtraProviderCards(saved.filter((item:any)=>item&&typeof item.id==='string'&&['groq','gemini','nvidia','cloudflare','openrouter'].includes(item.provider)&&typeof item.model==='string'&&(item.provider==='groq'?GROQ_TEXT_MODELS.some(model=>model.id===item.model):item.provider==='gemini'?GEMINI_TEXT_MODELS.some(model=>model.id===item.model):item.provider==='nvidia'?NVIDIA_TEXT_MODELS.some(model=>model.id===item.model):item.provider==='cloudflare'?CLOUDFLARE_TEXT_MODELS.some(model=>model.id===item.model):OPENROUTER_TEXT_MODELS.some(model=>model.id===item.model))).map((item:any)=>({id:item.id,provider:item.provider,model:item.model,apiKey:typeof item.apiKey==='string'?item.apiKey:'',accountId:typeof item.accountId==='string'?item.accountId:'',apiKeyId:typeof item.apiKeyId==='string'?item.apiKeyId:'api-1',apiKeyVisible:false,question:'',answer:'',busy:false})));}catch{}finally{setExtraProvidersLoaded(true);}}).catch(()=>setExtraProvidersLoaded(true));
    (async()=>{
      try{
        const stored=await SecureStore.getItemAsync('tinchodoko.ai.apiKeys.v1');
        if(stored){
          const parsed=JSON.parse(stored);const next:any={};
          for(const provider of ['groq','gemini','nvidia','cloudflare','openrouter']){
            const list=Array.isArray(parsed?.[provider])?parsed[provider]:[];
            next[provider]=list.length?list.map((item:any,index:number)=>({id:'api-'+(index+1),apiKey:typeof item.apiKey==='string'?item.apiKey:'',accountId:typeof item.accountId==='string'?item.accountId:'',visible:false})):[{id:'api-1',apiKey:'',accountId:'',visible:false}];
          }
          const selected:any={};for(const provider of ['groq','gemini','nvidia','cloudflare','openrouter'])selected[provider]=typeof parsed?.selected?.[provider]==='string'?parsed.selected[provider]:'api-1';
          setApiKeys(next);setSelectedApiByProvider(selected);setApiKeysLoaded(true);return;
        }
        const [g,ge,n,cf,cfid,o]=await Promise.all([SecureStore.getItemAsync('tinchodoko.groq.apiKey'),SecureStore.getItemAsync('tinchodoko.gemini.apiKey'),SecureStore.getItemAsync('tinchodoko.nvidia.apiKey'),SecureStore.getItemAsync('tinchodoko.cloudflare.apiToken'),SecureStore.getItemAsync('tinchodoko.cloudflare.accountId'),SecureStore.getItemAsync('tinchodoko.openrouter.apiKey')]);
        setApiKeys({groq:[{id:'api-1',apiKey:g??'',accountId:'',visible:false}],gemini:[{id:'api-1',apiKey:ge??'',accountId:'',visible:false}],nvidia:[{id:'api-1',apiKey:n??'',accountId:'',visible:false}],cloudflare:[{id:'api-1',apiKey:cf??'',accountId:cfid??'',visible:false}],openrouter:[{id:'api-1',apiKey:o??'',accountId:'',visible:false}]});setApiKeysLoaded(true);
      }catch{setApiKeysLoaded(true);}
    })();
    SecureStore.getItemAsync('tinchodoko.profile.refreshInterval').then(raw=>{
      if (!raw) return;
      try {
        const saved=JSON.parse(raw) as {unit?:'seconds'|'minutes';value?:number};
        if ((saved.unit==='seconds'||saved.unit==='minutes') && Number.isInteger(saved.value)) {
          const min=saved.unit==='seconds'?5:1;
          const max=saved.unit==='seconds'?60:10;
          if (saved.value!>=min && saved.value!<=max) {
            setIntervalUnit(saved.unit);
            setIntervalValue(saved.value!);
            setAppliedIntervalUnit(saved.unit);
            setAppliedIntervalValue(saved.value!);
          }
        }
      } catch { /* Ignore invalid saved interval and keep 5 seconds. */ }
    }).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.positions.favorites').then(raw=>{try{const saved=JSON.parse(raw??'[]');if(Array.isArray(saved))setFavoriteInstruments(saved.filter((x):x is string=>typeof x==='string'));}catch{}}).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.positions.refreshInterval').then(raw=>{
      if (!raw) return;
      try { const saved=JSON.parse(raw) as {value?:number}; if(Number.isInteger(saved.value)&&saved.value!>=5&&saved.value!<=60){setPositionsInterval(saved.value!);setPositionsAppliedInterval(saved.value!);} } catch {}
    }).catch(()=>{});
    SecureStore.getItemAsync('tinchodoko.history.refreshInterval').then(raw=>{
      if (!raw) return;
      try {
        const saved=JSON.parse(raw) as {unit?:'seconds'|'minutes';value?:number};
        if ((saved.unit==='seconds'||saved.unit==='minutes') && Number.isInteger(saved.value)) {
          const min=saved.unit==='seconds'?5:1;
          const max=saved.unit==='seconds'?60:10;
          if (saved.value!>=min && saved.value!<=max) {
            setHistoryIntervalUnit(saved.unit);
            setHistoryIntervalValue(saved.value!);
            setAppliedHistoryIntervalUnit(saved.unit);
            setAppliedHistoryIntervalValue(saved.value!);
          }
        }
      } catch { /* Keep the history default at five seconds. */ }
    }).catch(()=>{});
    void cleanupInstalledUpdateApks();
  },[]);

  useEffect(()=>{if(!extraProvidersLoaded)return;void SecureStore.setItemAsync('tinchodoko.ai.extraProviders',JSON.stringify(extraProviderCards.map(({id,provider,model,apiKeyId,apiKey,accountId})=>({id,provider,model,apiKeyId,apiKey,accountId})))).catch(()=>{});},[extraProviderCards,extraProvidersLoaded]);
  useEffect(()=>{if(!apiKeysLoaded||!extraProvidersLoaded)return;setExtraProviderCards(current=>current.map(card=>{const entry=apiKeys[card.provider].find(item=>item.id===card.apiKeyId)??apiKeys[card.provider].find(item=>item.apiKey===card.apiKey)??apiKeys[card.provider][0];return entry?{...card,apiKeyId:entry.id,apiKey:entry.apiKey,accountId:entry.accountId}:card;}));},[apiKeys,apiKeysLoaded,extraProvidersLoaded]);
  useEffect(()=>{if(!apiKeysLoaded)return;void SecureStore.setItemAsync('tinchodoko.ai.apiKeys.v1',JSON.stringify({selected:selectedApiByProvider,groq:apiKeys.groq.map(({id,apiKey,accountId})=>({id,apiKey,accountId})),gemini:apiKeys.gemini.map(({id,apiKey,accountId})=>({id,apiKey,accountId})),nvidia:apiKeys.nvidia.map(({id,apiKey,accountId})=>({id,apiKey,accountId})),cloudflare:apiKeys.cloudflare.map(({id,apiKey,accountId})=>({id,apiKey,accountId})),openrouter:apiKeys.openrouter.map(({id,apiKey,accountId})=>({id,apiKey,accountId}))})).catch(()=>{});},[apiKeys,selectedApiByProvider,apiKeysLoaded]);
  useEffect(()=>{if(!apiKeysLoaded)return;const selected=(p:AiProvider):ApiKeyEntry|undefined=>apiKeys[p].find((x:ApiKeyEntry)=>x.id===selectedApiByProvider[p])??apiKeys[p][0];const g=selected('groq'),ge=selected('gemini'),n=selected('nvidia'),cf=selected('cloudflare'),o=selected('openrouter');setGroqApiKey(g?.apiKey??'');setGeminiApiKey(ge?.apiKey??'');setNvidiaApiKey(n?.apiKey??'');setCloudflareApiToken(cf?.apiKey??'');setCloudflareAccountId(cf?.accountId??'');setOpenrouterApiKey(o?.apiKey??'');},[apiKeys,selectedApiByProvider,apiKeysLoaded]);

  // Mantiene un único flujo firmado por cuenta y se resincroniza al reconectar.
  useEffect(()=>{
    if (!accessPoint || !autoRefresh || !c.apiKey || !c.secret || !c.accountId) {
      setStreamStatus('off');
      return;
    }
    let cancelled=false;
    let socket: WebSocket | null=null;
    let retryTimer: ReturnType<typeof setTimeout> | null=null;
    let retryDelay=3000;
    const scheduleReconnect=()=>{
      if (cancelled || retryTimer) return;
      retryTimer=setTimeout(()=>{ retryTimer=null; void startStream(); },retryDelay);
      retryDelay=Math.min(retryDelay*2,30000);
    };
    const startStream=async()=>{
      if (cancelled) return;
      try {
        const next=await openExnessAccountStream(c,accessPoint,state=>{
          if (cancelled || !autoRefreshRef.current) return;
          if (state.balance !== undefined) setBalance(state.balance);
          if (state.equity !== undefined) setEquity(state.equity);
          if (state.usedMargin !== undefined) setUsedMargin(state.usedMargin);
          // La fecha refleja la consulta REST programada, no cada evento WebSocket.
          // El stream sigue actualizando balance/equity en tiempo real sin alterar el intervalo visible.
          setStatus('online');
        },stream=>{
          if (cancelled || !autoRefreshRef.current) return;
          setStreamStatus(stream);
          if (stream==='connected') retryDelay=3000;
          if (stream==='disconnected' || stream==='error') scheduleReconnect();
        });
        if (cancelled) { next.close(); return; }
        socket=next;
      } catch {
        if (!cancelled) { setStreamStatus('error'); scheduleReconnect(); }
      }
    };
    void startStream();
    return ()=>{
      cancelled=true;
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
    };
  },[accessPoint,autoRefresh,c.apiKey,c.secret,c.accountId]);

  useEffect(()=>{
    if (!accessPoint || !autoRefresh) return;
    const intervalMs = (appliedIntervalUnit==='seconds' ? appliedIntervalValue : appliedIntervalValue*60) * 1000;
    const timer = setInterval(()=>{ void refresh(true); }, intervalMs);
    return ()=>clearInterval(timer);
  },[accessPoint,autoRefresh,appliedIntervalUnit,appliedIntervalValue]);

  function getProviderModels(provider:AiProvider):Array<{id:string;name:string}> {
    const models=provider==='groq'
      ? GROQ_TEXT_MODELS.map(model=>({id:model.id,name:model.name}))
      : provider==='gemini'
        ? GEMINI_TEXT_MODELS.map(model=>({id:model.id,name:model.name}))
        : provider==='nvidia'
          ? NVIDIA_TEXT_MODELS.map(model=>({id:model.id,name:model.name}))
          : provider==='cloudflare'
            ? CLOUDFLARE_TEXT_MODELS.map(model=>({id:model.id,name:model.name}))
            : OPENROUTER_TEXT_MODELS.map(model=>({id:model.id,name:model.name}));
    return models.sort((a,b)=>a.name.localeCompare(b.name,'es',{sensitivity:'base'}));
  }
  function providerLabel(provider:AiProvider):string {
    return provider==='groq'?'GROQ':provider==='gemini'?'GEMINI':provider==='nvidia'?'NVIDIA':provider==='cloudflare'?'CLOUDFLARE':'OPENROUTER';
  }
  function modelIdentity(provider:AiProvider,modelId:string):string {
    const model=getProviderModels(provider).find(item=>item.id===modelId);
    return (model?.name??modelId).toLowerCase().replace(/[^a-z0-9]/g,'');
  }
  function selectedModelIdentities(excludeCardId?:string):string[] {
    const selected:Array<{provider:AiProvider;model:string}>=[
      {provider:'groq',model:groqModel},{provider:'gemini',model:geminiModel},
      {provider:'nvidia',model:nvidiaModel},{provider:'cloudflare',model:cloudflareModel},
      {provider:'openrouter',model:openrouterModel},
      ...extraProviderCards.filter(card=>card.id!==excludeCardId).map(card=>({provider:card.provider,model:card.model})),
    ];
    return selected.map(item=>modelIdentity(item.provider,item.model));
  }
  function modelUsedByOther(provider:AiProvider,modelId:string,currentModelId:string,excludeCardId?:string):boolean {
    if(modelId===currentModelId)return false;
    return selectedModelIdentities(excludeCardId).includes(modelIdentity(provider,modelId));
  }
  function apiEntries(provider:AiProvider):ApiKeyEntry[]{return apiKeys[provider]??[];}
  function selectApi(provider:AiProvider,id:string|null){setSelectedApiByProvider(current=>({...current,[provider]:id}));if(provider==='groq')setGroqStatus('offline');else if(provider==='gemini')setGeminiStatus('offline');else if(provider==='nvidia')setNvidiaStatus('offline');else if(provider==='cloudflare')setCloudflareStatus('offline');else setOpenrouterStatus('offline');}
  function updateApiKeyEntry(provider:AiProvider,id:string,field:'apiKey'|'accountId',value:string){setApiKeys(current=>({...current,[provider]:current[provider].map(item=>item.id===id?{...item,[field]:value}:item)}));if(field==='apiKey'||provider==='cloudflare'){if(provider==='groq')setGroqStatus('offline');else if(provider==='gemini')setGeminiStatus('offline');else if(provider==='nvidia')setNvidiaStatus('offline');else if(provider==='cloudflare')setCloudflareStatus('offline');else setOpenrouterStatus('offline');}}
  function addApiKey(provider:AiProvider){setApiKeys(current=>({...current,[provider]:[...current[provider],{id:'api-'+(current[provider].length+1),apiKey:'',accountId:'',visible:false}]}));}
  function removeApiKey(provider:AiProvider,id:string){if(id==='api-1')return;setApiKeys(current=>({...current,[provider]:current[provider].filter(item=>item.id!==id).map((item,index)=>({...item,id:'api-'+(index+1)}))}));setSelectedApiByProvider(current=>({...current,[provider]:current[provider]===id?'api-1':current[provider]}));}
  function toggleApiVisibility(provider:AiProvider,id:string){setApiKeys(current=>({...current,[provider]:current[provider].map(item=>item.id===id?{...item,visible:!item.visible}:item)}));}
  function selectedApiLabel(provider:AiProvider):string{const id=selectedApiByProvider[provider];return id&&apiKeys[provider].some(item=>item.id===id)?id.replace('api-','API - '):'SIN API';}
  function renderProviderModelSelector(provider:AiProvider,model:string,extraCardId?:string){
    const menuId=extraCardId?('model-extra-'+extraCardId):('model-'+provider);
    const models=getProviderModels(provider);
    const setModel=(modelId:string)=>{
      if(modelUsedByOther(provider,modelId,model,extraCardId))return;
      if(extraCardId){
        changeExtraProviderModel(extraCardId,modelId);
      } else if(provider==='groq'){setGroqModel(modelId);SecureStore.setItemAsync('tinchodoko.groq.model',modelId).catch(()=>{});}
      else if(provider==='gemini'){setGeminiModel(modelId);SecureStore.setItemAsync('tinchodoko.gemini.model',modelId).catch(()=>{});}
      else if(provider==='nvidia'){setNvidiaModel(modelId);SecureStore.setItemAsync('tinchodoko.nvidia.model',modelId).catch(()=>{});}
      else if(provider==='cloudflare'){setCloudflareModel(modelId);SecureStore.setItemAsync('tinchodoko.cloudflare.model',modelId).catch(()=>{});}
      else {setOpenrouterModel(modelId);SecureStore.setItemAsync('tinchodoko.openrouter.model',modelId).catch(()=>{});}
      setExtraProviderMenuId(null);
    };
    return <View style={{gap:8}}>
      <Text style={s.aiLabel}>MODELO</Text>
      <Pressable onPress={()=>setExtraProviderMenuId(current=>current===menuId?null:menuId)} style={s.select}>
        <Text style={s.selectText}>{models.find(item=>item.id===model)?.name??model}</Text>
        <Text style={s.selectArrow}>{extraProviderMenuId===menuId?'▲':'▼'}</Text>
      </Pressable>
      {extraProviderMenuId===menuId&&<View style={s.menu}>{models.filter(item=>!modelUsedByOther(provider,item.id,model,extraCardId)).map(item=><Pressable key={item.id} onPress={()=>setModel(item.id)} style={s.menuItem}><Text style={[s.menuText,item.id===model&&{fontWeight:'900'}]}>{item.name}</Text></Pressable>)}</View>}
    </View>;
  }
  function providerReady(provider:AiProvider):boolean {
    if(provider==='groq')return !!groqApiKey.trim()&&groqStatus==='online';
    if(provider==='gemini')return !!geminiApiKey.trim()&&geminiStatus==='online';
    if(provider==='nvidia')return !!nvidiaApiKey.trim()&&nvidiaStatus==='online';
    if(provider==='cloudflare')return !!cloudflareApiToken.trim()&&!!cloudflareAccountId.trim()&&cloudflareStatus==='online';
    return !!openrouterApiKey.trim()&&openrouterStatus==='online';
  }
  function addExtraProvider(provider:AiProvider) {
    const models=getProviderModels(provider);
    const used=selectedModelIdentities();
    const available=models.find(model=>!used.includes(modelIdentity(provider,model.id)));
    if(!available){Alert.alert('Sin modelos disponibles',`Todos los modelos de ${providerLabel(provider)} ya están seleccionados en otros recuadros.`);return;}
    const id='provider-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7);
    const selectedId=selectedApiByProvider[provider]??'api-1';
    const selectedEntry=apiKeys[provider].find(item=>item.id===selectedId)??apiKeys[provider][0];
    const initialCredentials={apiKeyId:selectedEntry?.id??'api-1',apiKey:selectedEntry?.apiKey??'',accountId:selectedEntry?.accountId??''};
    setExtraProviderCards(current=>[...current,{id,provider,model:available.id,...initialCredentials,apiKeyVisible:false,question:'',answer:'',busy:false}]);
    setProviderPickerOpen(false);
  }
  function changeExtraProviderModel(cardId:string,modelId:string) {
    setExtraProviderCards(current=>current.map(card=>{
      if(card.id!==cardId)return card;
      if(modelUsedByOther(card.provider,modelId,card.model,card.id)){
        Alert.alert('Modelo no disponible','Este modelo ya está seleccionado en otro proveedor o recuadro. Cada modelo solo puede utilizarse una vez.');
        return card;
      }
      return {...card,model:modelId,question:'',answer:''};
    }));
  }
  function removeExtraProvider(cardId:string) {setExtraProviderCards(current=>current.filter(card=>card.id!==cardId));}
  function addAllExtraProviderModels() {
    const providers:AiProvider[]=['cloudflare','gemini','groq','nvidia','openrouter'];
    const used=new Set(selectedModelIdentities());
    const cardsToAdd:Array<ExtraProviderCard>=[];

    const credentialsFor=(provider:AiProvider)=>{const selectedId=selectedApiByProvider[provider]??'api-1';const entry=apiKeys[provider].find(item=>item.id===selectedId)??apiKeys[provider][0];return {apiKeyId:entry?.id??'api-1',apiKey:entry?.apiKey??'',accountId:entry?.accountId??''};};

    const now=Date.now();
    let index=0;
    for(const provider of providers){
      for(const model of getProviderModels(provider)){
        const identity=modelIdentity(provider,model.id);
        if(used.has(identity)) continue;
        used.add(identity);
        const credentials=credentialsFor(provider);
        cardsToAdd.push({
          id:`provider-${now.toString(36)}-${(index++).toString(36)}`,
          provider,
          model:model.id,
          ...credentials,
          apiKeyVisible:false,
          question:'',
          answer:'',
          busy:false,
        });
      }
    }

    if(!cardsToAdd.length){
      Alert.alert('Sin modelos disponibles','Todos los modelos disponibles de todos los proveedores ya están seleccionados.');
      return;
    }

    setExtraProviderCards(current=>[...current,...cardsToAdd]);
    setProviderPickerOpen(false);
  }
  function clearExtraProviders() {setExtraProviderCards([]);setExtraProviderMenuId(null);setProviderPickerOpen(false);Alert.alert('Proveedores eliminados','Se eliminaron todos los proveedores agregados. Los proveedores predeterminados no fueron modificados.');}
  function confirmDeleteApiKey(provider:AiProvider,cardId?:string) {
    Alert.alert('Eliminar clave de API',`¿Desea eliminar la clave de API de ${providerLabel(provider)}?\n\nRecuerde que esta no se puede recuperar una vez eliminada.`,[
      {text:'CANCELAR',style:'cancel'},
      {text:'ELIMINAR',style:'destructive',onPress:()=>{
        if(cardId)setExtraProviderCards(current=>current.map(card=>card.id===cardId?{...card,apiKey:'',accountId:'',answer:'',question:''}:card));
        else if(provider==='groq'){setGroqApiKey('');setGroqStatus('offline');void SecureStore.deleteItemAsync('tinchodoko.groq.apiKey').catch(()=>{});}
        else if(provider==='gemini'){setGeminiApiKey('');setGeminiStatus('offline');void SecureStore.deleteItemAsync('tinchodoko.gemini.apiKey').catch(()=>{});}
        else if(provider==='nvidia'){setNvidiaApiKey('');setNvidiaStatus('offline');void SecureStore.deleteItemAsync('tinchodoko.nvidia.apiKey').catch(()=>{});}
        else if(provider==='cloudflare'){setCloudflareApiToken('');setCloudflareAccountId('');setCloudflareStatus('offline');void SecureStore.deleteItemAsync('tinchodoko.cloudflare.apiToken').catch(()=>{});void SecureStore.deleteItemAsync('tinchodoko.cloudflare.accountId').catch(()=>{});}
        else {setOpenrouterApiKey('');setOpenrouterStatus('offline');void SecureStore.deleteItemAsync('tinchodoko.openrouter.apiKey').catch(()=>{});}
      }}]);
  }
  function updateExtraCredential(cardId:string,field:'apiKey'|'accountId',value:string) {setExtraProviderCards(current=>current.map(card=>card.id===cardId?{...card,[field]:value,answer:'',question:''}:card));}
  function selectExtraApiKey(cardId:string,apiKeyId:string){const card=extraProviderCards.find(item=>item.id===cardId);if(!card)return;const entry=apiKeys[card.provider].find(item=>item.id===apiKeyId);if(!entry)return;setExtraProviderCards(current=>current.map(item=>item.id===cardId?{...item,apiKeyId:entry.id,apiKey:entry.apiKey,accountId:entry.accountId,answer:'',question:''}:item));setExtraProviderMenuId(null);}
  async function testExtraProvider(cardId:string) {
    const card=extraProviderCards.find(item=>item.id===cardId);
    if(!card)return;
    const credentialReady=!!card.apiKey.trim()&&(card.provider!=='cloudflare'||!!card.accountId.trim());
    if(!credentialReady){Alert.alert('Proveedor no conectado',`Ingresá las credenciales de ${providerLabel(card.provider)} en este recuadro.`);return;}
    const a=Math.floor(Math.random()*91)+10,b=Math.floor(Math.random()*91)+10;
    const question=`¿Cuánto es ${a} + ${b}?`;
    setExtraProviderCards(current=>current.map(item=>item.id===cardId?{...item,busy:true,question,answer:''}:item));
    try{
      let answer='';
      if(card.provider==='groq')answer=await askGroq(card.apiKey,question,card.model);
      else if(card.provider==='gemini')answer=await askGemini(card.apiKey,question,card.model);
      else if(card.provider==='nvidia')answer=await askNvidia(card.apiKey,question,card.model);
      else if(card.provider==='cloudflare')answer=await askCloudflare(card.apiKey,card.accountId,question,card.model);
      else answer=await askOpenRouter(card.apiKey,question,card.model);
      setExtraProviderCards(current=>current.map(item=>item.id===cardId?{...item,answer,busy:false}:item));
    }catch(error){setExtraProviderCards(current=>current.map(item=>item.id===cardId?{...item,answer:error instanceof Error?error.message:String(error),busy:false}:item));}
  }

  async function connectGroq() {
    const key=groqApiKey.trim();
    if (!key) { Alert.alert('GROQ','Ingresá una API KEY de Groq.'); return; }
    setGroqBusy(true); setGroqStatus('connecting');
    try {
      const availableModels=await validateGroqApiKey(key);
      const selectedAvailable=availableModels.includes(groqModel);
      const nextModel=selectedAvailable ? groqModel : (availableModels.find(id=>GROQ_TEXT_MODELS.some(model=>model.id===id)) ?? DEFAULT_GROQ_MODEL);
      setGroqModel(nextModel);
      await SecureStore.setItemAsync('tinchodoko.groq.apiKey',key);
      await SecureStore.setItemAsync('tinchodoko.groq.model',nextModel);
      setGroqStatus('online'); setGroqAnswer(''); setGroqQuestion('');
      Alert.alert('Groq','Conexión establecida correctamente.');
    } catch(e) {
      setGroqStatus('offline');
      Alert.alert('Conexión Groq fallida',e instanceof Error?e.message:String(e));
    } finally { setGroqBusy(false); }
  }

  function generateGroqMathQuestion(): string {
    const a=Math.floor(Math.random()*91)+10;
    const b=Math.floor(Math.random()*91)+10;
    return `¿Cuánto es ${a} + ${b}?`;
  }

  async function testGroq() {
    const key=groqApiKey.trim();
    if (!key) { Alert.alert('GROQ','Primero ingresá y conectá una API KEY.'); return; }
    setGroqBusy(true);
    try {
      const question=generateGroqMathQuestion();
      setGroqQuestion(question); setGroqAnswer('');
      const answer=await askGroq(key,question,groqModel);
      setGroqAnswer(answer); setGroqStatus('online');
    } catch(e) {
      setGroqStatus('offline'); setGroqAnswer(e instanceof Error?e.message:String(e));
    } finally { setGroqBusy(false); }
  }

  async function connectGemini() {
    const key=geminiApiKey.trim();
    if (!key) { Alert.alert('GEMINI','Ingresá una API KEY de Gemini.'); return; }
    setGeminiBusy(true); setGeminiStatus('connecting');
    try {
      await validateGeminiApiKey(key,geminiModel);
      await SecureStore.setItemAsync('tinchodoko.gemini.apiKey',key);
      await SecureStore.setItemAsync('tinchodoko.gemini.model',geminiModel);
      setGeminiStatus('online'); setGeminiAnswer(''); setGeminiQuestion('');
      Alert.alert('Gemini','Conexión establecida correctamente.');
    } catch(e) {
      setGeminiStatus('offline');
      Alert.alert('Conexión Gemini fallida',e instanceof Error?e.message:String(e));
    } finally { setGeminiBusy(false); }
  }

  function generateGeminiMathQuestion(): string {
    const a=Math.floor(Math.random()*91)+10;
    const b=Math.floor(Math.random()*91)+10;
    return `¿Cuánto es ${a} + ${b}?`;
  }

  async function testGemini() {
    const key=geminiApiKey.trim();
    if (!key) { Alert.alert('GEMINI','Primero ingresá y conectá una API KEY.'); return; }
    setGeminiBusy(true);
    try {
      const question=generateGeminiMathQuestion();
      setGeminiQuestion(question); setGeminiAnswer('');
      const answer=await askGemini(key,question,geminiModel);
      setGeminiAnswer(answer); setGeminiStatus('online');
    } catch(e) {
      setGeminiStatus('offline'); setGeminiAnswer(e instanceof Error?e.message:String(e));
    } finally { setGeminiBusy(false); }
  }


  async function connectNvidia() {
    const key=nvidiaApiKey.trim();
    if (!key) { Alert.alert('NVIDIA','Ingresá una API KEY de NVIDIA.'); return; }
    setNvidiaBusy(true); setNvidiaStatus('connecting');
    try {
      const availableModels=await validateNvidiaApiKey(key);
      const selectedAvailable=availableModels.includes(nvidiaModel);
      const nextModel=selectedAvailable ? nvidiaModel : (availableModels.find(id=>NVIDIA_TEXT_MODELS.some(model=>model.id===id)) ?? DEFAULT_NVIDIA_MODEL);
      setNvidiaModel(nextModel);
      await SecureStore.setItemAsync('tinchodoko.nvidia.apiKey',key);
      await SecureStore.setItemAsync('tinchodoko.nvidia.model',nextModel);
      setNvidiaStatus('online'); setNvidiaAnswer(''); setNvidiaQuestion('');
      Alert.alert('NVIDIA','Conexión establecida correctamente.');
    } catch(e) {
      setNvidiaStatus('offline');
      Alert.alert('Conexión NVIDIA fallida',e instanceof Error?e.message:String(e));
    } finally { setNvidiaBusy(false); }
  }

  function generateNvidiaMathQuestion(): string {
    const a=Math.floor(Math.random()*91)+10;
    const b=Math.floor(Math.random()*91)+10;
    return `¿Cuánto es ${a} + ${b}?`;
  }

  async function testNvidia() {
    const key=nvidiaApiKey.trim();
    if (!key) { Alert.alert('NVIDIA','Primero ingresá y conectá una API KEY.'); return; }
    setNvidiaBusy(true);
    try {
      const question=generateNvidiaMathQuestion();
      setNvidiaQuestion(question); setNvidiaAnswer('');
      const answer=await askNvidia(key,question,nvidiaModel);
      setNvidiaAnswer(answer); setNvidiaStatus('online');
    } catch(e) {
      setNvidiaStatus('offline'); setNvidiaAnswer(e instanceof Error?e.message:String(e));
    } finally { setNvidiaBusy(false); }
  }

  async function connectCloudflare() {
    const token=cloudflareApiToken.trim();
    const accountId=cloudflareAccountId.trim();
    if (!token) { Alert.alert('CLOUDFLARE','Ingresá el API TOKEN de Cloudflare.'); return; }
    if (!/^[a-f0-9]{32}$/i.test(accountId)) { Alert.alert('CLOUDFLARE','Ingresá un ACCOUNT ID válido de 32 caracteres hexadecimales.'); return; }
    setCloudflareBusy(true); setCloudflareStatus('connecting');
    try {
      await validateCloudflareCredentials(token,accountId);
      await SecureStore.setItemAsync('tinchodoko.cloudflare.apiToken',token);
      await SecureStore.setItemAsync('tinchodoko.cloudflare.accountId',accountId);
      await SecureStore.setItemAsync('tinchodoko.cloudflare.model',cloudflareModel);
      setCloudflareStatus('online'); setCloudflareAnswer(''); setCloudflareQuestion('');
      Alert.alert('Cloudflare','Credenciales verificadas correctamente. Gemma 4 quedó configurado como modelo disponible.');
    } catch(e) {
      setCloudflareStatus('offline');
      Alert.alert('Conexión Cloudflare fallida',e instanceof Error?e.message:String(e));
    } finally { setCloudflareBusy(false); }
  }

  function generateCloudflareMathQuestion(): string {
    const a=Math.floor(Math.random()*91)+10;
    const b=Math.floor(Math.random()*91)+10;
    return `¿Cuánto es ${a} + ${b}?`;
  }

  async function testCloudflare() {
    const token=cloudflareApiToken.trim();
    const accountId=cloudflareAccountId.trim();
    if (!token || !accountId) { Alert.alert('CLOUDFLARE','Primero ingresá y conectá el API TOKEN y el ACCOUNT ID.'); return; }
    await runCloudflareTest(token,accountId);
  }

  async function runCloudflareTest(token:string,accountId:string) {
    setCloudflareBusy(true);
    try {
      const question=generateCloudflareMathQuestion();
      setCloudflareQuestion(question); setCloudflareAnswer('');
      const answer=await askCloudflare(token,accountId,question,cloudflareModel);
      setCloudflareAnswer(answer); setCloudflareStatus('online');
    } catch(e) {
      setCloudflareStatus('offline'); setCloudflareAnswer(e instanceof Error?e.message:String(e));
    } finally { setCloudflareBusy(false); }
  }

  async function connectOpenRouter() {
    const key=openrouterApiKey.trim();
    if (!key) { Alert.alert('OPENROUTER','Ingresá una API KEY de OpenRouter.'); return; }
    setOpenrouterBusy(true); setOpenrouterStatus('connecting');
    try {
      await validateOpenRouterApiKey(key);
      await SecureStore.setItemAsync('tinchodoko.openrouter.apiKey',key);
      await SecureStore.setItemAsync('tinchodoko.openrouter.model',openrouterModel);
      setOpenrouterStatus('online'); setOpenrouterAnswer(''); setOpenrouterQuestion('');
      Alert.alert('OpenRouter','API KEY verificada correctamente. Seleccioná un modelo y ejecutá TEST para comprobar su disponibilidad.');
    } catch(e) {
      setOpenrouterStatus('offline');
      Alert.alert('Conexión OpenRouter fallida',e instanceof Error?e.message:String(e));
    } finally { setOpenrouterBusy(false); }
  }

  function generateOpenRouterMathQuestion(): string {
    const a=Math.floor(Math.random()*91)+10;
    const b=Math.floor(Math.random()*91)+10;
    return `¿Cuánto es ${a} + ${b}?`;
  }

  async function testOpenRouter() {
    const key=openrouterApiKey.trim();
    if (!key) { Alert.alert('OPENROUTER','Primero ingresá y conectá una API KEY.'); return; }
    setOpenrouterBusy(true);
    try {
      const question=generateOpenRouterMathQuestion();
      setOpenrouterQuestion(question); setOpenrouterAnswer('');
      const answer=await askOpenRouter(key,question,openrouterModel);
      setOpenrouterAnswer(answer); setOpenrouterStatus('online');
    } catch(e) {
      setOpenrouterStatus('offline'); setOpenrouterAnswer(e instanceof Error?e.message:String(e));
    } finally { setOpenrouterBusy(false); }
  }

  async function connect(credentials: Credentials = c, silent = false) {
    setBusy(true); setStatus('connecting');
    try {
      // Validate the credentials first. Never overwrite the persisted
      // credentials with empty/invalid values when startup or a connection
      // attempt fails.
      const r=await connectToExness(credentials);
      await saveCredentials(credentials);
      setC(credentials);
      setBalance('—'); setEquity('—'); setUsedMargin('—'); setAccessPoint(r.accessPoint); setStatus('online');
      setHistoryPair('*'); setHistoryData(null); setHistoryLastSync(null); setHistoryStatus('offline');
      setLast(null);
      autoRefreshRef.current=false;
      setAutoRefresh(false);
      historyAutoRefreshRef.current=false;
      setHistoryAutoRefresh(false);
    } catch(e) {
      setStatus('offline');
      if (!silent) Alert.alert('Conexión fallida',e instanceof Error?e.message:String(e));
    } finally { setBusy(false); }
  }

  const minInterval = intervalUnit==='seconds' ? 5 : 1;
  const maxInterval = intervalUnit==='seconds' ? 60 : 10;
  const intervalLabel = intervalUnit==='seconds'
    ? `${String(intervalValue).padStart(2,'0')}S`
    : `${intervalValue}M`;

  const pnlValue = (() => { const b=Number(balance); const e=Number(equity); if (!Number.isFinite(b)||!Number.isFinite(e)) return null; return e-b; })();

  function setSliderFromLocation(pageX:number, width:number) {
    const usableWidth = Math.max(1, width - 18);
    const localX=pageX-sliderLeft;
    const ratio = Math.max(0, Math.min(1, (localX - 9) / usableWidth));
    const next = Math.round(minInterval + ratio * (maxInterval - minInterval));
    setIntervalValue(next);
  }
  const sliderThumbPosition = 9 + ((intervalValue - minInterval) / (maxInterval - minInterval)) * Math.max(1, sliderWidth - 18);

  async function saveSelectedInterval() {
    setSavingInterval(true);
    try {
      await SecureStore.setItemAsync('tinchodoko.profile.refreshInterval',JSON.stringify({unit:intervalUnit,value:intervalValue}));
      setAppliedIntervalUnit(intervalUnit);
      setAppliedIntervalValue(intervalValue);
      Alert.alert('Intervalo guardado',`El intervalo predeterminado ahora es ${intervalLabel}.`);
    } catch(e) {
      Alert.alert('No se pudo guardar el intervalo',e instanceof Error?e.message:String(e));
    } finally { setSavingInterval(false); }
  }

  async function refresh(automatic=false) {
    if (automatic && !autoRefreshRef.current) return;
    if(busy) return;
    setBusy(true);
    try {
      const r=await getAccountSnapshot(c,accessPoint);
      if (automatic && !autoRefreshRef.current) return;
      setBalance(r.balance ?? 'No disponible en la respuesta');
      setEquity(r.equity ?? 'No disponible en la respuesta');
      setUsedMargin(r.usedMargin ?? 'No disponible en la respuesta');
      setStatus('online');
      setLast(new Date());
    } catch(e) {
      if (automatic && !autoRefreshRef.current) return;
      setStatus('offline'); Alert.alert('Actualización fallida',e instanceof Error?e.message:String(e));
    } finally { setBusy(false); }
  }


  async function loadHistory(mode: 'active'|'past' = historyMode, automatic=false, allowWithoutPair=false) {
    if (!historyPair && !allowWithoutPair) {
      setHistoryData(null);
      setHistoryError('Seleccioná un par o MOSTRAR TODO para consultar las órdenes.');
      setHistoryStatus('offline');
      return;
    }
    if (!accessPoint || !c.apiKey || !c.secret || !c.accountId) {
      setHistoryError('Primero conectá tu cuenta de Exness desde CONEXIÓN.');
      setHistoryStatus('offline');
      return;
    }
    if (historyLoadingRef.current && automatic) return;
    historyLoadingRef.current=true;
    setHistoryLoading(true);
    if (!automatic) setHistoryError('');
    try {
      const data=await getTradingHistory(c,accessPoint,'all');
      if (automatic && !historyAutoRefreshRef.current) return;
      setHistoryData(data);
      setHistoryStatus('online');
      setHistoryLastSync(new Date());
      setHistoryError('');
    } catch(e) {
      if (!automatic || historyAutoRefreshRef.current) {
        setHistoryError(e instanceof Error?e.message:String(e));
        setHistoryStatus('offline');
      }
    } finally { historyLoadingRef.current=false; setHistoryLoading(false); }
  }
  const historyMinInterval=historyIntervalUnit==='seconds'?5:1;
  const historyMaxInterval=historyIntervalUnit==='seconds'?60:10;
  const historyIntervalLabel=historyIntervalUnit==='seconds' ? String(historyIntervalValue).padStart(2,'0')+'S' : historyIntervalValue+'M';
  const historySliderThumbPosition=9+((historyIntervalValue-historyMinInterval)/(historyMaxInterval-historyMinInterval))*Math.max(1,historySliderWidth-18);
  function setHistorySliderFromLocation(pageX:number,width:number) {
    const usableWidth=Math.max(1,width-18);
    const localX=pageX-historySliderLeft;
    const ratio=Math.max(0,Math.min(1,(localX-9)/usableWidth));
    setHistoryIntervalValue(Math.round(historyMinInterval+ratio*(historyMaxInterval-historyMinInterval)));
  }
  async function saveHistoryInterval() {
    setHistorySavingInterval(true);
    try {
      await SecureStore.setItemAsync('tinchodoko.history.refreshInterval',JSON.stringify({unit:historyIntervalUnit,value:historyIntervalValue}));
      setAppliedHistoryIntervalUnit(historyIntervalUnit);
      setAppliedHistoryIntervalValue(historyIntervalValue);
      Alert.alert('Intervalo guardado','El intervalo de HISTORIAL ahora es '+historyIntervalLabel+'.');
    } catch(e) { Alert.alert('No se pudo guardar el intervalo',e instanceof Error?e.message:String(e)); }
    finally { setHistorySavingInterval(false); }
  }
  useEffect(()=>{
    if (!historyAutoRefresh || !accessPoint || !historyData) return;
    const intervalMs=(appliedHistoryIntervalUnit==='seconds'?appliedHistoryIntervalValue:appliedHistoryIntervalValue*60)*1000;
    const timer=setInterval(()=>{ if (historyAutoRefreshRef.current) void loadHistory(historyMode,true); },intervalMs);
    return ()=>clearInterval(timer);
  },[historyAutoRefresh,accessPoint,!!historyData,historyMode,appliedHistoryIntervalUnit,appliedHistoryIntervalValue]);

  useEffect(()=>{
    if(screen!=='app') return;
    let cancelled=false;
    // Prefer the persistent public registry. It is generated by a workflow_run
    // after every Android build, including failed and cancelled builds.
    const normalizedFallback = (() => {
      const currentBuild = Number(BUILD_INFO.build);
      if (!Number.isFinite(currentBuild) || currentBuild <= 0) return BUILD_HISTORY_FALLBACK;
      const byBuild = new Map(BUILD_HISTORY_FALLBACK.map(run => [run.run_number, run]));
      for (let runNumber = 0; runNumber <= currentBuild; runNumber++) {
        if (!byBuild.has(runNumber)) {
          byBuild.set(runNumber, {
            run_number: runNumber,
            conclusion: null,
            status: 'unknown',
            display_title: runNumber === 0 ? 'Initial Android foundation: Connection and Profile screens.' : 'Build #V' + runNumber,
          });
        }
      }
      return [...byBuild.values()].sort((a,b) => a.run_number - b.run_number);
    })();
    setBuildRuns(normalizedFallback);
    setBuildRunsLoading(false);

    const applyRegistry=(data:any)=>{
      const builds=Array.isArray(data?.builds)?data.builds:[];
      const byBuild=new Map<number,{run_number:number;conclusion:string|null;status:string;display_title:string}>();
      for(const fallback of normalizedFallback) byBuild.set(fallback.run_number,fallback);
      for(const run of builds){
        const runNumber=Number(run?.run_number);
        if(!Number.isFinite(runNumber)) continue;
        byBuild.set(runNumber,{
          run_number:runNumber,
          conclusion:run?.conclusion??null,
          status:String(run?.status??'unknown'),
          display_title:String(run?.display_title??'Build #V'+runNumber),
        });
      }
      setBuildRuns([...byBuild.values()].sort((a,b)=>a.run_number-b.run_number));
    };

    const loadBuildRegistry=async()=>{
      try{
        const response=await fetch('https://raw.githubusercontent.com/Tinchodoko/tinchodoko-ai-assistant/main/build-registry.json?_='+Date.now(),{
          headers:{Accept:'application/json','Cache-Control':'no-cache'}
        });
        if(!response.ok) throw new Error('Registry HTTP '+response.status);
        applyRegistry(await response.json());
        return true;
      }catch{
        return false;
      }
    };

    const loadAllBuildRuns=async()=>{
      if(await loadBuildRegistry() || cancelled) return;
      try{
        const allRuns:any[]=[];
        for(let page=1;page<=20&&!cancelled;page++){
          const response=await fetch(`https://api.github.com/repos/Tinchodoko/tinchodoko-ai-assistant/actions/runs?per_page=100&page=${page}&_=${Date.now()}`,{headers:{Accept:'application/vnd.github+json','Cache-Control':'no-cache'}});
          if(!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
          const data=await response.json();
          const pageRuns=Array.isArray(data.workflow_runs)?data.workflow_runs:[];
          allRuns.push(...pageRuns);
          if(pageRuns.length<100) break;
        }
        if(!cancelled) applyRegistry({builds:allRuns});
      }catch{
        // Keep the bundled registry. Never replace it with an empty list.
      }
    };
    void loadAllBuildRuns();
    return ()=>{cancelled=true;};
  },[screen]);

  const orderedBuildRuns=buildRuns.slice().sort((a,b)=>a.run_number-b.run_number);
  const filteredBuildRuns=orderedBuildRuns.filter(run=>{
    const cancelled=run.conclusion==='cancelled'||run.conclusion==='skipped'||run.status==='cancelled'||run.status==='skipped';
    const failed=run.conclusion==='failure'||run.conclusion==='timed_out';
    const success=run.conclusion==='success';
    return (cancelled&&buildFilters.cancelled)||(failed&&buildFilters.failed)||(success&&buildFilters.success);
  });
  function toggleBuildFilter(key:'cancelled'|'failed'|'success') {
    setBuildFilters(old=>{
      if(old[key]&&Object.values(old).filter(Boolean).length===1) return old;
      return {...old,[key]:!old[key]};
    });
  }

  function handleSwipeStart(event:any) { swipeStart.current={x:event.nativeEvent.pageX,y:event.nativeEvent.pageY}; }

  useEffect(()=>{
    const sub=AppState.addEventListener('change',state=>{
      setAppIsActive(state==='active');
      if(state==='active')setAppActiveTick(v=>v+1);
    });
    return ()=>sub.remove();
  },[]);

  useEffect(()=>{
    if((screen!=='positions'&&screen!=='market')||!accessPoint||!c.apiKey||!c.secret||!c.accountId)return;
    let cancelled=false;setInstrumentLoading(true);setInstrumentError('');
    getAvailableInstruments(c,accessPoint).then(items=>{
      if(cancelled)return;setInstrumentList(items);
      if(selectedInstrument && !items.includes(selectedInstrument))setSelectedInstrument('');
    }).catch(error=>{if(!cancelled)setInstrumentError(error instanceof Error?error.message:String(error));})
      .finally(()=>{if(!cancelled)setInstrumentLoading(false);});
    return ()=>{cancelled=true;};
  },[screen,accessPoint,c.apiKey,c.secret,c.accountId]);

  useEffect(()=>{
    if(screen!=='positions'||!selectedInstrument||!accessPoint){setTick(null);setTickStatus('offline');tickSocketRef.current?.close();tickSocketRef.current=null;return;}
    let cancelled=false;let socket:WebSocket|null=null;setTickStatus('connecting');setInstrumentConditions(null);
    getInstrumentConditions(c,accessPoint,selectedInstrument).then(value=>{if(!cancelled)setInstrumentConditions(value);})
      .catch(error=>{if(!cancelled)setInstrumentError(error instanceof Error?error.message:String(error));});
    openExnessTickStream(c,accessPoint,selectedInstrument,value=>{if(!cancelled){setTick(value);setPositionsLastSync(new Date());}},state=>{
      if(!cancelled)setTickStatus(state==='connected'?'online':state==='connecting'?'connecting':'offline');
    }).then(next=>{if(cancelled){next.close();return;}socket=next;tickSocketRef.current=next;})
      .catch(error=>{if(!cancelled){setTickStatus('offline');setInstrumentError(error instanceof Error?error.message:String(error));}});
    return ()=>{cancelled=true;socket?.close();if(tickSocketRef.current===socket)tickSocketRef.current=null;};
  },[screen,selectedInstrument,accessPoint,c.apiKey,c.secret,c.accountId,appActiveTick]);

  useEffect(()=>{
    if(screen!=='positions'||!positionsAutoRefresh||!selectedInstrument||!accessPoint)return;
    const timer=setInterval(()=>{getInstrumentConditions(c,accessPoint,selectedInstrument).then(value=>{setInstrumentConditions(value);setPositionsLastSync(new Date());}).catch(()=>setTickStatus('offline'));},positionsAppliedInterval*1000);
    return ()=>clearInterval(timer);
  },[screen,positionsAutoRefresh,selectedInstrument,accessPoint,positionsAppliedInterval,c.apiKey,c.secret,c.accountId]);

  async function savePositionsInterval(){
    setPositionsSavingInterval(true);
    try{await SecureStore.setItemAsync('tinchodoko.positions.refreshInterval',JSON.stringify({value:positionsInterval}));setPositionsAppliedInterval(positionsInterval);Alert.alert('Intervalo guardado',`El intervalo de POSICIONES ahora es ${positionsInterval} segundos.`);}
    catch(error){Alert.alert('No se pudo guardar el intervalo',error instanceof Error?error.message:String(error));}
    finally{setPositionsSavingInterval(false);}
  }
  function setVolumeFromLocation(pageX:number,width:number,left:number,setter:(value:string)=>void){
    const usableWidth=Math.max(1,width-18);const localX=pageX-left;const ratio=Math.max(0,Math.min(1,(localX-9)/usableWidth));
    setter((0.01+ratio*0.99).toFixed(2));
  }
  function volumeThumbPosition(value:string,width:number){const amount=Math.max(0.01,Math.min(1,Number(value)||0.01));return 9+((amount-0.01)/0.99)*Math.max(1,width-18);}
  function validateOrderVolume(raw:string):string|null{
    const value=raw.trim().replace(',','.');if(!/^(?:0|[0-9]+)(?:\.[0-9]+)?$/.test(value))return null;
    const amount=Number(value);if(!Number.isFinite(amount)||amount<0.01||amount>1)return null;
    const min=Number(instrumentConditions?.volume_min??0.01),max=Math.min(1,Number(instrumentConditions?.volume_max??1)),step=Number(instrumentConditions?.volume_step??0.01);
    if(amount<min||amount>max)return null;
    if(Number.isFinite(step)&&step>0&&Math.abs(amount/step-Math.round(amount/step))>1e-7)return null;
    return value;
  }
  function validateOrderPrice(raw:string,label:string):string|undefined|null{
    const value=raw.trim().replace(',','.');if(!value)return undefined;
    if(!/^(?:[0-9]+)(?:\.[0-9]+)?$/.test(value)||!Number.isFinite(Number(value))||Number(value)<=0)return null;
    const digits=instrumentConditions?.point_digits;
    if(typeof digits==='number'&&value.includes('.')&&value.split('.')[1].length>digits){Alert.alert('Precisión inválida',`${label}: Exness permite como máximo ${digits} decimales para ${selectedInstrument}.`);return null;}
    return value;
  }
  async function submitMarketOrder(){
    if(positionSubmitting)return;if(status!=='online'||!accessPoint){Alert.alert('Cuenta desconectada','Conectá tu cuenta Exness antes de enviar una orden.');return;}
    if(!selectedInstrument){Alert.alert('Instrumento requerido','Seleccioná un instrumento disponible de Exness.');return;}
    const volume=validateOrderVolume(marketVolume);if(!volume){Alert.alert('Volumen inválido','INGRESA UN VALOR DE LOTE VÁLIDO DE 0.01 A 1 LOTES PORFAVOR');return;}
    const sl=validateOrderPrice(marketStopLoss,'STOP LOSS'),tp=validateOrderPrice(marketTakeProfit,'TAKE PROFIT');if(sl===null||tp===null)return;
    const currentPrice=tick?(tick.bid+tick.ask)/2:NaN;
    if(!Number.isFinite(currentPrice)){Alert.alert('Precio no disponible','Esperá la cotización actual de Exness.');return;}
    if(tp!==undefined&&!(marketDirection==='buy'?Number(tp)>currentPrice:Number(tp)<currentPrice)){Alert.alert('VALOR DE TP/SL INCORRECTO','VALOR DE TP/SL INCORRECTO, DEBE SER '+(marketDirection==='buy'?'MAYOR':'MENOR')+' A ('+currentPrice+')');return;}
    if(sl!==undefined&&!(marketDirection==='buy'?Number(sl)<currentPrice:Number(sl)>currentPrice)){Alert.alert('VALOR DE TP/SL INCORRECTO','VALOR DE TP/SL INCORRECTO, DEBE SER '+(marketDirection==='buy'?'MENOR':'MAYOR')+' A ('+currentPrice+')');return;}
    setPositionSubmitting(true);try{const result=await openMarketPosition(c,accessPoint,{instrument:selectedInstrument,direction:marketDirection,volume,stopLoss:sl,takeProfit:tp});
      Alert.alert('Solicitud de MARKET ORDER enviada',`Exness aceptó la solicitud.\\nOperación: ${String(result.operation_id??'pendiente')}\\nEstado: ${String(result.status??'accepted')}`);setPositionsLastSync(new Date());}
    catch(error){Alert.alert('No se pudo abrir la MARKET ORDER',error instanceof Error?error.message:String(error));}finally{setPositionSubmitting(false);}
  }
  async function submitLimitOrder(){
    if(positionSubmitting)return;if(status!=='online'||!accessPoint){Alert.alert('Cuenta desconectada','Conectá tu cuenta Exness antes de enviar una orden.');return;}
    if(!selectedInstrument){Alert.alert('Instrumento requerido','Seleccioná un instrumento disponible de Exness.');return;}
    const volume=validateOrderVolume(limitVolume);if(!volume){Alert.alert('Volumen inválido','INGRESA UN VALOR DE LOTE VÁLIDO DE 0.01 A 1 LOTES PORFAVOR');return;}
    const entry=validateOrderPrice(limitEntryPrice,'ENTRY PRICE'),sl=validateOrderPrice(limitStopLoss,'STOP LOSS'),tp=validateOrderPrice(limitTakeProfit,'TAKE PROFIT');
    if(entry===null||sl===null||tp===null)return;if(entry===undefined){Alert.alert('Precio requerido','Ingresá el ENTRY PRICE de la orden límite.');return;}
    const currentPrice=tick?(tick.bid+tick.ask)/2:NaN;
    if(!Number.isFinite(currentPrice)){Alert.alert('Precio no disponible','Esperá la cotización actual de Exness.');return;}
    if(!(limitDirection==='buy'?Number(entry)<currentPrice:Number(entry)>currentPrice)){Alert.alert('PRECIO DE ENTRADA INCORRECTO','PRECIO DE ENTRADA INCORRECTO, DEBE SER '+(limitDirection==='buy'?'MENOR':'MAYOR')+' QUE ('+currentPrice+')');return;}
    if(tp!==undefined&&!(limitDirection==='buy'?Number(tp)>Number(entry):Number(tp)<Number(entry))){Alert.alert('VALOR DE TP/SL INCORRECTO','VALOR DE TP/SL INCORRECTO, DEBE SER '+(limitDirection==='buy'?'MAYOR':'MENOR')+' A ('+entry+')');return;}
    if(sl!==undefined&&!(limitDirection==='buy'?Number(sl)<Number(entry):Number(sl)>Number(entry))){Alert.alert('VALOR DE TP/SL INCORRECTO','VALOR DE TP/SL INCORRECTO, DEBE SER '+(limitDirection==='buy'?'MENOR':'MAYOR')+' A ('+entry+')');return;}
    setPositionSubmitting(true);try{const result=await placeLimitOrder(c,accessPoint,{instrument:selectedInstrument,direction:limitDirection,volume,price:entry,stopLoss:sl,takeProfit:tp});
      Alert.alert('Solicitud de LIMIT ORDER enviada',`Exness aceptó la solicitud.\\nOperación: ${String(result.operation_id??'pendiente')}\\nEstado: ${String(result.status??'accepted')}`);setPositionsLastSync(new Date());}
    catch(error){Alert.alert('No se pudo crear la LIMIT ORDER',error instanceof Error?error.message:String(error));}finally{setPositionSubmitting(false);}
  }

  function handleSwipeEnd(event:any) {
    const start=swipeStart.current; swipeStart.current=null; if(!start)return;
    const dx=event.nativeEvent.pageX-start.x,dy=event.nativeEvent.pageY-start.y;
    if(Math.abs(dx)<75||Math.abs(dx)<Math.abs(dy)*1.25)return;
    const steps: Array<{screen:Screen;mode?:'active'|'past'}>=[{screen:'connection'},{screen:'profile'},{screen:'positions'},{screen:'history',mode:'active'},{screen:'history',mode:'past'},{screen:'app'}];
    const current=steps.findIndex(step=>step.screen===screen&&(step.screen!=='history'||step.mode===historyMode));
    const next=steps[Math.max(0,Math.min(steps.length-1,current+(dx<0?1:-1)))];
    if(next){setScreen(next.screen);if(next.mode)setHistoryMode(next.mode);setHistoryMenuOpen(false);setIntervalMenu(false);setHistoryIntervalMenu(false);}
  }
  function openHistory() {
    // Entrar a HISTORIAL nunca dispara consultas: la primera sincronización
    // queda bajo control del usuario mediante ACTUALIZAR HISTORIAL.
    setScreen('history');
  }
  function historyValue(item:Record<string,unknown>,key:string,fallback='—') { const value=item[key]; return value===undefined||value===null||value===''?fallback:String(value); }
  function configuredPrice(item:Record<string,unknown>|undefined,key:'stop_loss_price'|'take_profit_price') {
    if (!item) return 'NO CONFIGURADO';
    const value=item[key];
    return value===undefined||value===null||value===''||Number(value)===0?'NO CONFIGURADO':String(value);
  }
  function historyDate(item:Record<string,unknown>,...keys:string[]) {
    for(const key of keys){const raw=item[key];if(typeof raw==='string'||typeof raw==='number'){const d=new Date(raw);if(!Number.isNaN(d.getTime()))return d.toLocaleString('es-AR',{timeZone:'America/Argentina/Buenos_Aires'});}}
    return 'Fecha no disponible';
  }
  function historyOrderPnl(order:Record<string,unknown>) {
    const orderId=String(order.order_id??'');
    if(!orderId) return 'NO DISPONIBLE';
    const related=(historyData?.deals??[]).map(item=>item.deal&&typeof item.deal==='object'?item.deal as Record<string,unknown>:item)
      .filter(deal=>String(deal.order_id??'')===orderId);
    if(!related.length) return 'NO DISPONIBLE';
    let total=0,hasValue=false,currency='';
    for(const deal of related) {
      const profit=deal.profit&&typeof deal.profit==='object'?deal.profit as Record<string,unknown>:{};
      const amount=Number(profit.amount);
      if(Number.isFinite(amount)){total+=amount;hasValue=true;}
      const commission=Number(deal.commission);
      if(deal.commission!==undefined&&deal.commission!==null&&deal.commission!==''&&Number.isFinite(commission)){total+=commission;hasValue=true;}
      if(!currency&&typeof profit.currency==='string') currency=profit.currency;
    }
    if(!hasValue) return 'NO DISPONIBLE';
    return `${total>=0?'+':''}${total.toFixed(2)}${currency?' '+currency:''}`;
  }
  const filteredPositionInstruments=positionCategory==='Favorites'
    ? instrumentList.filter(symbol=>favoriteInstruments.includes(symbol))
    : instrumentList.filter(symbol=>classifyExnessInstrument(symbol)===positionCategory);
  function toggleFavorite(symbol:string){
    setFavoriteInstruments(current=>{
      const next=current.includes(symbol)?current.filter(x=>x!==symbol):[...current,symbol];
      void SecureStore.setItemAsync('tinchodoko.positions.favorites',JSON.stringify(next)).catch(()=>{});
      return next;
    });
  }
  function setPositionCategoryAndClear(category:'Crypto'|'Forex'|'Favorites'){
    setPositionCategory(category);setInstrumentCategoryMenu(false);setInstrumentMenuOpen(false);
    if(category==='Favorites' ? !favoriteInstruments.includes(selectedInstrument) : classifyExnessInstrument(selectedInstrument)!==category)setSelectedInstrument('');
  }
  const historySymbols=historyData?Array.from(new Set([...historyData.positions.map(x=>String(x.instrument??'')),...historyData.activeOrders.map(x=>String(x.instrument??'')),...historyData.pastOrders.map(x=>{const o=x.order&&typeof x.order==='object'?x.order as Record<string,unknown>:x;return String(o.instrument??'');}),...historyData.deals.map(x=>{const d=x.deal&&typeof x.deal==='object'?x.deal as Record<string,unknown>:x;return String(d.instrument??'');})].filter(x=>x&&x!=='undefined'))).sort():[];
  const selectedActivePositions=(historyData?.positions??[]).filter(x=>historyPair==='*'||x.instrument===historyPair);
  const selectedActiveOrders=(historyData?.activeOrders??[]).filter(x=>String(x.order_type??'').toLowerCase()!=='sltp'&&(historyPair==='*'||x.instrument===historyPair));
  const selectedPastOrders=(historyData?.pastOrders??[]).filter(item=>{
    const order=item.order&&typeof item.order==='object'?item.order as Record<string,unknown>:item;
    return historyPair==='*'||String(order.instrument??'')===historyPair;
  });
  const pastOrderGroups=selectedPastOrders.reduce<{buy:typeof selectedPastOrders;sell:typeof selectedPastOrders;cancelled:typeof selectedPastOrders}>((groups,item)=>{
    const order=item.order&&typeof item.order==='object'?item.order as Record<string,unknown>:item;
    const state=String(order.state??order.order_state??'').toUpperCase();
    const direction=String(order.direction??'').toLowerCase();
    if(/CANCEL|REJECT|EXPIRE/.test(state)) groups.cancelled.push(item);
    else if(direction==='buy') groups.buy.push(item);
    else if(direction==='sell') groups.sell.push(item);
    else groups.cancelled.push(item);
    return groups;
  },{buy:[] as typeof selectedPastOrders,sell:[] as typeof selectedPastOrders,cancelled:[] as typeof selectedPastOrders});
  function historyPnlStyle(value:string):TextStyle|undefined {
    const amount=Number(value.replace(/[^0-9+-.]/g,''));
    if(!Number.isFinite(amount)) return undefined;
    if(amount===0) return s.pnlZero;
    return amount>0?s.pnlPositive:s.pnlNegative;
  }
  function renderPastOrderCard(item:any,index:number) {
    const order=item.order&&typeof item.order==='object'?item.order as Record<string,unknown>:item;
    const state=String(order.state??order.order_state??'').toUpperCase();
    const direction=String(order.direction??'').toLowerCase();
    const pnl=state==='FILLED'?historyOrderPnl(order):'—';
    const stateStyle=state==='FILLED'?(direction==='buy'?s.pnlPositive:s.pnlNegative):s.pendingText;
    return <View key={String(order.order_id??index)} style={s.historyCard}>
      <View style={s.historyCardHeader}><PairIdentity instrument={historyValue(order,'instrument','')}/><Text style={stateStyle}>{state||'FINALIZADA'}</Text></View>
      <Info label="ID ORDEN" value={historyValue(order,'order_id')}/>
      <View style={s.info}><Text style={s.infoLabel}>DIRECCIÓN</Text><Text style={[s.infoValue,direction==='buy'?s.pnlPositive:direction==='sell'?s.pnlNegative:undefined]}>{historyValue(order,'direction')}</Text></View>
      <Info label="VOLUMEN" value={historyValue(order,'volume')}/><Info label="PRECIO DE ENTRADA" value={historyValue(order,'price')}/>
      <Info label="STOP LOSS" value={configuredPrice(order,'stop_loss_price')}/><Info label="TAKE PROFIT" value={configuredPrice(order,'take_profit_price')}/>
      <Info label="PNL" value={pnl} valueStyle={historyPnlStyle(pnl)}/><Info label="FECHA Y HORA" value={historyDate(item,'event_time')}/>
    </View>;
  }
  function beginEdit(target:'position'|'order', targetId:string, field:'price'|'stop_loss_price'|'take_profit_price', previous:string, instrument:string, otherField?:'stop_loss_price'|'take_profit_price', otherValue?:string, positionId?:string, basePrice?:number) {
    const cleanId=targetId.trim();
    const cleanPositionId=(positionId??'').trim();
    const createSltp=target==='position' && !/^\d{1,20}$/.test(cleanId);
    if (createSltp && !/^\d{1,20}$/.test(cleanPositionId)) {
      Alert.alert('No se puede modificar', 'Exness no devolvió un ID de posición válido.');
      return;
    }
    if (!createSltp && !/^\d{1,20}$/.test(cleanId)) {
      Alert.alert('No se puede modificar', 'Exness no devolvió un ID de orden válido para este precio.');
      return;
    }
    const otherConfigured=otherValue && otherValue!=='NO CONFIGURADO' && otherValue!=='—' && Number(otherValue)>0 ? otherValue : undefined;
    setTradeAction({kind:'edit',target,targetId:cleanId,positionId:cleanPositionId,createSltp,field,previous,instrument,value:previous==='—'||previous==='NO CONFIGURADO'?'':previous,otherField:otherConfigured?otherField:undefined,otherValue:otherConfigured,basePrice});
  }
  function beginClose(target:'position'|'order', targetId:string, instrument:string, pnl:number|null) {
    setTradeConfirm({kind:'close',target,targetId,instrument,pnl});
  }
  function confirmEditInput() {
    if (!tradeAction || tradeAction.kind!=='edit') return;
    const value=(tradeAction.value??'').trim().replace(',', '.');
    if (!value || !/^[+]?(?:0*[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) {
      Alert.alert('Valor inválido','Ingresá un precio válido mayor que 0.');
      return;
    }
    const base=Number(tradeAction.basePrice);
    if(tradeAction.target==='position' && Number.isFinite(base) && (tradeAction.field==='stop_loss_price'||tradeAction.field==='take_profit_price')){
      const pos=historyData?.positions.find((p: Record<string, unknown>)=>String(p.position_id??'')===String(tradeAction.positionId??''));
      const buyDirection=String(pos?.direction??'').toLowerCase()==='buy';
      const price=Number(value);
      const valid=tradeAction.field==='take_profit_price' ? (buyDirection ? price>base : price<base) : (buyDirection ? price<base : price>base);
      if(!valid){
        const relation=tradeAction.field==='take_profit_price' ? (buyDirection?'MAYOR':'MENOR') : (buyDirection?'MENOR':'MAYOR');
        Alert.alert('VALOR DE TP/SL INCORRECTO','VALOR DE TP/SL INCORRECTO, DEBE SER '+relation+' A ('+base+')');
        return;
      }
    }
    setTradeConfirm({...tradeAction,value});
    setTradeAction(null);
  }
  async function executeTradeAction() {
    if (!tradeConfirm) return;
    setTradeBusy(true);
    try {
      if (tradeConfirm.kind==='edit') {
        if (!tradeConfirm.field || !tradeConfirm.value) throw new Error('Falta el valor de modificación.');
        const payload: Record<string, string> = {[tradeConfirm.field!]: tradeConfirm.value!};
        if (tradeConfirm.otherField && tradeConfirm.otherValue) payload[tradeConfirm.otherField] = tradeConfirm.otherValue.replace(',', '.').trim();
        if (tradeConfirm.createSltp && tradeConfirm.positionId) {
          await createPositionSltp(c,accessPoint,tradeConfirm.positionId,payload);
        } else {
          await modifyActiveOrder(c,accessPoint,tradeConfirm.targetId,payload);
        }
        setTradeConfirm(null);
        Alert.alert('Solicitud enviada','Exness aceptó la modificación. El resultado final se actualizará en el próximo snapshot.');
      } else if (tradeConfirm.target==='position') {
        await closePosition(c,accessPoint,tradeConfirm.targetId);
        setTradeConfirm(null);
        Alert.alert('Solicitud enviada','Exness aceptó el cierre de la posición. El resultado final se actualizará en el próximo snapshot.');
      } else {
        await cancelActiveOrder(c,accessPoint,tradeConfirm.targetId);
        setTradeConfirm(null);
        Alert.alert('Solicitud enviada','Exness aceptó la cancelación de la orden pendiente. El resultado final se actualizará en el próximo snapshot.');
      }
      void loadHistory('active');
    } catch(e) {
      Alert.alert('Operación fallida',e instanceof Error?e.message:String(e));
    } finally {
      setTradeBusy(false);
    }
  }

  async function checkUpdate() {
    setCheckingUpdate(true);
    setLatestVersion(null); setLatestBuild(null); setLatestApkUrl(null);
    try {
      type Release = {
        tag_name?:string; name?:string; draft?:boolean; prerelease?:boolean;
        assets?:Array<{name?:string;browser_download_url?:string}>;
      };
      const headers = {
        Accept: 'application/vnd.github+json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      };
      let release:Release|null = null;
      let primaryError = '';
      // Primary source: tiny public manifest on raw.githubusercontent.com.
      // This avoids GitHub API rate limits and the /releases/latest cache path.
      try {
        const manifestRes=await fetch(`${UPDATE_MANIFEST_URL}?_=${Date.now()}`, { headers });
        if (!manifestRes.ok) throw new Error(`Manifest HTTP ${manifestRes.status}`);
        const manifest=await manifestRes.json() as {build?:number;tag?:string;apk_url?:string};
        const manifestBuild=Number(manifest.build);
        if (!Number.isSafeInteger(manifestBuild) || manifestBuild<1 || !manifest.apk_url || !/^https:\/\/github\.com\/Tinchodoko\/tinchodoko-ai-assistant\/releases\/download\//.test(manifest.apk_url)) {
          throw new Error('El manifiesto de actualización no contiene build o APK válido.');
        }
        release={
          tag_name:manifest.tag || `v${manifestBuild}`,
          draft:false,
          prerelease:false,
          assets:[{name:'app-release.apk',browser_download_url:manifest.apk_url}],
        };
      } catch(e) {
        primaryError=e instanceof Error?e.message:String(e);
      }

      // Fallback 1: GitHub's canonical latest-stable endpoint.
      if (!release) {
        try {
          const res=await fetch(`${LATEST_RELEASE_API}?_=${Date.now()}`, { headers });
          if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
          const candidate=await res.json() as Release;
          const tag=candidate.tag_name || candidate.name || '';
          const apk=candidate.assets?.find(asset=>asset.name==='app-release.apk' && !!asset.browser_download_url);
          if (releaseBuildNumber(tag)>0 && !candidate.draft && !candidate.prerelease && apk?.browser_download_url) {
            release=candidate;
          } else {
            primaryError='La respuesta latest no contiene una Release estable con app-release.apk.';
          }
        } catch(e) {
          primaryError=`${primaryError}; latest: ${e instanceof Error?e.message:String(e)}`;
        }
      }

      // Fallback 2: enumerate releases and choose the highest valid stable build.
      if (!release) {
        const listRes=await fetch(`https://api.github.com/repos/Tinchodoko/tinchodoko-ai-assistant/releases?per_page=30&_=${Date.now()}`, { headers });
        if (!listRes.ok) throw new Error(`No se pudo consultar el manifiesto (${primaryError}) ni Releases (HTTP ${listRes.status}).`);
        const releases=await listRes.json() as Release[];
        release=releases
          .filter(item=>!item.draft && !item.prerelease)
          .filter(item=>releaseBuildNumber(item.tag_name || item.name || '')>0)
          .filter(item=>item.assets?.some(asset=>asset.name==='app-release.apk' && !!asset.browser_download_url))
          .sort((a,b)=>releaseBuildNumber(b.tag_name || b.name || '')-releaseBuildNumber(a.tag_name || a.name || ''))[0] || null;
      }

      if (!release) throw new Error('GitHub no devolvió ninguna Release estable válida con app-release.apk.');
      const tag=release.tag_name || release.name || '';
      const remoteBuild=releaseBuildNumber(tag);
      const apk=release.assets?.find(asset=>asset.name==='app-release.apk' && !!asset.browser_download_url);
      if (!apk?.browser_download_url || remoteBuild<1) throw new Error('La Release encontrada no tiene una versión o APK válido.');
      setLatestVersion(tag); setLatestBuild(remoteBuild); setLatestApkUrl(apk.browser_download_url);
      if (remoteBuild > Number(BUILD_INFO.build)) {
        Alert.alert('Actualización disponible', `Versión instalada: V${BUILD_INFO.build}. Nueva versión: ${tag}. Pulsa ACTUALIZAR APP para descargarla e iniciar el instalador de Android.`);
      } else {
        Alert.alert('Actualización', `La aplicación ya está actualizada (V${BUILD_INFO.build}). Última Release: ${tag}.`);
      }
    } catch(e) {
      setLatestVersion(null); setLatestBuild(null); setLatestApkUrl(null);
      Alert.alert('No se pudo comprobar', e instanceof Error?e.message:String(e));
    } finally { setCheckingUpdate(false); }
  }

  async function updateApp() {
    if (!latestApkUrl || !latestBuild || latestBuild <= Number(BUILD_INFO.build)) {
      Alert.alert('Actualización', 'Primero busca una actualización disponible.');
      return;
    }
    const directory=FileSystem.cacheDirectory;
    if (!directory) {
      Alert.alert('Actualización', 'No se encontró el directorio temporal para descargar el APK.');
      return;
    }
    setDownloadingUpdate(true);
    const localUri=`${directory}tinchodoko-update-v${latestBuild}.apk`;
    try {
      await FileSystem.deleteAsync(localUri,{idempotent:true});
      const download=await FileSystem.downloadAsync(latestApkUrl,localUri);
      if (download.status!==200) throw new Error(`No se pudo descargar el APK (HTTP ${download.status}).`);
      const info=await FileSystem.getInfoAsync(download.uri);
      if (!info.exists || (info.size??0)<1024*1024) throw new Error('El APK descargado está incompleto o vacío.');
      const contentUri=await FileSystem.getContentUriAsync(download.uri);
      // Android muestra su propio instalador y solicita confirmación al usuario.
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW',{
        data:contentUri,
        type:'application/vnd.android.package-archive',
        flags:1,
      });
    } catch(e) {
      Alert.alert('No se pudo iniciar la instalación', e instanceof Error?e.message:String(e));
    } finally {
      setDownloadingUpdate(false);
    }
  }

  async function saveExnessCredentials() {
    const credentials: Credentials = {
      gatewayUrl: c.gatewayUrl.trim() || 'https://api.exness.com',
      apiKey: c.apiKey.trim(),
      secret: c.secret.trim(),
      accountId: c.accountId.trim(),
    };
    if (!credentials.apiKey || !credentials.secret || !credentials.accountId || !/^\d+$/.test(credentials.accountId)) {
      Alert.alert('Credenciales incompletas', 'Complete API KEY, SECRET y ACCOUNT antes de guardar.');
      return;
    }
    try {
      await saveCredentials(credentials);
      setC(credentials);
      Alert.alert('Credenciales guardadas', 'Las credenciales de Exness quedaron guardadas de forma segura y persistirán al cerrar, reiniciar o actualizar la aplicación.');
    } catch (e) {
      Alert.alert('No se pudieron guardar las credenciales', e instanceof Error ? e.message : String(e));
    }
  }

  const set=(key:keyof Credentials)=>(value:string)=>setC(x=>({...x,[key]:value}));
  const field=(label:string,key:keyof Credentials,secure=false,visible=false,toggle?:()=>void)=>(
    <View style={s.field} key={key}>
      <Text style={s.label}>{label}</Text>
      <View style={s.row}>
        <TextInput style={s.input} value={c[key]} onChangeText={set(key)} autoCapitalize="none" autoCorrect={false}
          secureTextEntry={secure&&!visible} placeholder={label} placeholderTextColor="#6f7785"/>
        {secure && <Pressable style={s.eye} onPress={toggle}><Text>{visible?'🙈':'👁️'}</Text></Pressable>}
      </View>
    </View>
  );

  function toggleAutoOperation(){
    if(autoOperationEnabled){setAutoOperationEnabled(false);setAutoOperationAccountId('');void SecureStore.setItemAsync('tinchodoko.ai.autoOperation.v1',JSON.stringify({enabled:false,accountId:''})).catch(()=>{});return;}
    if(!c.apiKey||!c.secret||!c.accountId||!accessPoint){Alert.alert('OPERACION AUTOMATICA','Primero conectá la cuenta Exness que vas a utilizar.');return;}
    Alert.alert('ACTIVAR OPERACION AUTOMATICA','Cuenta Exness: '+c.accountId+'\n\nLa aplicación abrirá automáticamente órdenes LIMIT BUY/SELL cuando el consenso de IA genere una operación válida con ENTRY, TP y SL.\n\nConfirmá que esta cuenta es DEMO. No actives esta función si la cuenta utiliza fondos reales.',[
      {text:'CANCELAR',style:'cancel'},
      {text:'CONFIRMAR DEMO Y ACTIVAR',onPress:()=>{setAutoOperationAccountId(c.accountId);setAutoOperationEnabled(true);void SecureStore.setItemAsync('tinchodoko.ai.autoOperation.v1',JSON.stringify({enabled:true,accountId:c.accountId})).catch(()=>Alert.alert('CONFIGURACION','No se pudo guardar la configuración de operación automática.'));}}
    ]);
  }

  const renderAssistantLauncherModal = () => providerSettingsOpen ? (<View style={s.modalBackdrop}><View style={[s.modalCard,s.assistantLauncherCard]}><Text style={s.modalTitle}>CONFIGURACIÓN</Text><Text style={s.modalSub}>Administrá los asistentes y sus proveedores.</Text><Pressable onPress={()=>setAssistantSettingsOpen(true)} style={s.addProviderButton}><Text style={s.addProviderText}>CONFIGURACIÓN DE ASISTENTES</Text><Text style={s.addProviderPlus}>＋</Text></Pressable><Pressable onPress={toggleAutoOperation} style={[s.addProviderButton,{borderWidth:1,borderColor:autoOperationEnabled?'#28d17c':'#e05252',backgroundColor:autoOperationEnabled?'rgba(40,209,124,0.12)':'rgba(224,82,82,0.12)'}]}><Text style={[s.addProviderText,{color:autoOperationEnabled?'#28d17c':'#e05252'}]}>OPERACION AUTOMATICA</Text><Text style={[s.addProviderPlus,{color:autoOperationEnabled?'#28d17c':'#e05252'}]}>{autoOperationEnabled?'ON':'OFF'}</Text></Pressable><Text style={s.modalSub}>{autoOperationEnabled?'ACTIVADA · Cuenta DEMO confirmada':'DESACTIVADA · Las órdenes requieren confirmación manual'}</Text><Pressable onPress={()=>setProviderSettingsOpen(false)} style={s.modalCancel}><Text style={s.modalCancelText}>CERRAR</Text></Pressable></View></View>) : null;

  const renderApiKeysModal = () => apiKeysSettingsOpen ? (<View style={s.modalBackdrop}>
    <View style={s.providerSettingsModal}>
      <View style={s.providerSettingsHeader}><Text style={s.providerSettingsTitle}>CLAVES DE API</Text><Pressable onPress={()=>setApiKeysSettingsOpen(false)} style={s.providerSettingsClose}><Text style={s.providerSettingsCloseText}>✕</Text></Pressable></View>
      <ScrollView style={s.providerSettingsScroll} contentContainerStyle={s.providerSettingsContent} showsVerticalScrollIndicator={false}>
        {(['cloudflare','gemini','groq','nvidia','openrouter'] as AiProvider[]).map(provider=><View key={provider} style={s.aiCard}>
          <View style={s.providerCardHeader}><Text style={s.aiProvider}>{providerLabel(provider)}</Text><Pressable onPress={()=>addApiKey(provider)} style={s.apiAddButton}><Text style={s.apiAddButtonText}>＋ AGREGAR OTRA API</Text></Pressable></View>
          {provider==='cloudflare'&&<Text style={s.apiManagerNote}>Cada API puede tener su ACCOUNT ID correspondiente.</Text>}
          {apiEntries(provider).map(entry=><View key={entry.id} style={s.apiKeyRow}>
            <Text style={s.apiKeyNumber}>{entry.id.replace('api-','API - ')}</Text>
            <View style={s.row}>
              <TextInput style={s.input} value={entry.apiKey} onChangeText={value=>updateApiKeyEntry(provider,entry.id,'apiKey',value)} autoCapitalize="none" autoCorrect={false} secureTextEntry={!entry.visible} placeholder={provider==='cloudflare'?'Ingresá tu API TOKEN de Cloudflare':'Ingresá tu API KEY de '+providerLabel(provider)} placeholderTextColor="#6f7785"/>
              <Pressable style={s.eye} onPress={()=>toggleApiVisibility(provider,entry.id)}><Text>{entry.visible?'🙈':'👁️'}</Text></Pressable>
              <Pressable style={s.clearKeyButton} onPress={()=>{if(entry.id!=='api-1')removeApiKey(provider,entry.id)}} disabled={entry.id==='api-1'}><Image source={require('./assets/borrador.png')} style={[s.borradorIcon,entry.id==='api-1'&&{opacity:.35}]} resizeMode="contain"/></Pressable>
              {entry.id!=='api-1'&&<Pressable style={s.apiRemoveButton} onPress={()=>removeApiKey(provider,entry.id)}><Text style={s.apiRemoveText}>✕</Text></Pressable>}
            </View>
            {provider==='cloudflare'&&<TextInput style={s.orderInput} value={entry.accountId} onChangeText={value=>updateApiKeyEntry(provider,entry.id,'accountId',value.trim())} autoCapitalize="none" autoCorrect={false} placeholder="ACCOUNT ID de Cloudflare" placeholderTextColor="#6f7785"/>}
          </View>)}
        </View>)}
      </ScrollView>
    </View>
  </View>) : null;

  const renderProviderSettingsModal = () => assistantSettingsOpen ? (<View style={s.modalBackdrop}>
    <View style={s.providerSettingsModal}>
      <View style={s.providerSettingsHeader}><Text style={s.providerSettingsTitle}>Configuración de Asistentes</Text><Pressable onPress={()=>setAssistantSettingsOpen(false)} style={s.providerSettingsClose}><Text style={s.providerSettingsCloseText}>✕</Text></Pressable></View>
      <Pressable onPress={()=>setApiKeysSettingsOpen(true)} style={s.addProviderButton}><Text style={s.addProviderText}>CLAVES DE API</Text><Text style={s.addProviderPlus}>＋</Text></Pressable>
      <ScrollView style={s.providerSettingsScroll} contentContainerStyle={s.providerSettingsContent} showsVerticalScrollIndicator={false}>
        {(['cloudflare','gemini','groq','nvidia','openrouter'] as AiProvider[]).map(provider=>{
          const selectedId=selectedApiByProvider[provider];
          const hasSelection=!!selectedId&&apiKeys[provider].some(item=>item.id===selectedId&&item.apiKey.trim());
          const model=provider==='groq'?groqModel:provider==='gemini'?geminiModel:provider==='nvidia'?nvidiaModel:provider==='cloudflare'?cloudflareModel:openrouterModel;
          return <View key={provider} style={s.aiCard}>
            <View style={s.providerCardHeader}><Text style={s.aiProvider}>{providerLabel(provider)}</Text><Text style={s.providerCardModel}>{getProviderModels(provider).find(item=>item.id===model)?.name??model}</Text></View>
            <Text style={s.aiLabel}>API</Text>
            {apiEntries(provider).filter(entry=>entry.apiKey.trim()).length>1?<><View style={s.providerApiSelectorRow}>
              <Pressable onPress={()=>setExtraProviderMenuId(current=>current===('api-'+provider)?null:'api-'+provider)} style={[s.select,{flex:1}]}><Text style={s.selectText}>{selectedApiLabel(provider)}</Text><Text style={s.selectArrow}>{extraProviderMenuId===('api-'+provider)?'▲':'▼'}</Text></Pressable>
              {hasSelection&&<Pressable onPress={()=>selectApi(provider,null)} style={s.providerApiRemove}><Text style={s.providerApiRemoveText}>✕</Text></Pressable>}
            </View>
            {extraProviderMenuId===('api-'+provider)&&<View style={s.menu}>{apiEntries(provider).filter(entry=>entry.apiKey.trim()).map(entry=><Pressable key={entry.id} onPress={()=>{selectApi(provider,entry.id);setExtraProviderMenuId(null);}} style={s.menuItem}><Text style={s.menuText}>{entry.id.replace('api-','API - ')}</Text></Pressable>)}</View>}</>:<View style={[s.select,{justifyContent:'center'}]}><Text style={s.selectText}>{hasSelection?'API - CLAVE CONFIGURADA':'API - SIN CLAVE'}</Text></View>}
            {renderProviderModelSelector(provider,model)}
            <View style={s.providerTestRow}>
              <Pressable disabled={!hasSelection||groqBusy||geminiBusy||nvidiaBusy||cloudflareBusy||openrouterBusy} onPress={()=>{
                if(provider==='groq') void testGroq();
                else if(provider==='gemini') void testGemini();
                else if(provider==='nvidia') void testNvidia();
                else if(provider==='cloudflare') void testCloudflare();
                else void testOpenRouter();
              }} style={[s.providerTestButton,(!hasSelection||groqBusy||geminiBusy||nvidiaBusy||cloudflareBusy||openrouterBusy)&&s.disabled]}>
                <Text style={s.providerTestButtonText}>PROBAR API</Text>
              </Pressable>
              <Text style={hasSelection?s.onlineText:s.offlineText}>{hasSelection?'API seleccionada: '+selectedApiLabel(provider):'No hay una API seleccionada'}</Text>
            </View>
            {provider==='groq'&&!!groqAnswer&&<Text style={s.providerTestResult} numberOfLines={3}>{groqAnswer}</Text>}
            {provider==='gemini'&&!!geminiAnswer&&<Text style={s.providerTestResult} numberOfLines={3}>{geminiAnswer}</Text>}
            {provider==='nvidia'&&!!nvidiaAnswer&&<Text style={s.providerTestResult} numberOfLines={3}>{nvidiaAnswer}</Text>}
            {provider==='cloudflare'&&!!cloudflareAnswer&&<Text style={s.providerTestResult} numberOfLines={3}>{cloudflareAnswer}</Text>}
            {provider==='openrouter'&&!!openrouterAnswer&&<Text style={s.providerTestResult} numberOfLines={3}>{openrouterAnswer}</Text>}
          </View>;
        })}
        {extraProviderCards.map(card=>{
          const providerName=providerLabel(card.provider);
          return <View key={card.id} style={s.aiCard}>
            <View style={s.providerCardHeader}>
              <Text style={s.aiProvider}>{providerName}</Text>
              <Text style={s.providerCardModel}>{getProviderModels(card.provider).find(item=>item.id===card.model)?.name??card.model}</Text>
            </View>
            <View style={s.providerExtraHeaderRow}>
              <Text style={s.providerExtraTag}>AGREGADO</Text>
              <Pressable onPress={()=>removeExtraProvider(card.id)} style={s.providerExtraRemove}><Text style={s.providerExtraRemoveText}>✕</Text></Pressable>
            </View>
            <Text style={s.aiLabel}>API</Text>
            {apiEntries(card.provider).filter(entry=>entry.apiKey.trim()).length>1?<><View style={s.providerApiSelectorRow}>
              <Pressable onPress={()=>setExtraProviderMenuId(current=>current===('extra-api-'+card.id)?null:'extra-api-'+card.id)} style={[s.select,{flex:1}]}><Text style={s.selectText} numberOfLines={1}>{card.apiKeyId.replace('api-','API - ')}</Text><Text style={s.selectArrow}>{extraProviderMenuId===('extra-api-'+card.id)?'▲':'▼'}</Text></Pressable>
            </View>
            {extraProviderMenuId===('extra-api-'+card.id)&&<View style={s.menu}>{apiEntries(card.provider).filter(entry=>entry.apiKey.trim()).map(entry=><Pressable key={entry.id} onPress={()=>selectExtraApiKey(card.id,entry.id)} style={s.menuItem}><Text style={s.menuText}>{entry.id.replace('api-','API - ')}</Text></Pressable>)}</View>}</>:<View style={[s.select,{justifyContent:'center'}]}><Text style={s.selectText}>{card.apiKey.trim()?'API - CLAVE CONFIGURADA':'API - SIN CLAVE'}</Text></View>}
            {card.provider==='cloudflare'&&<TextInput style={s.orderInput} value={card.accountId} onChangeText={value=>updateExtraCredential(card.id,'accountId',value.trim())} autoCapitalize="none" autoCorrect={false} placeholder="ACCOUNT ID de Cloudflare" placeholderTextColor="#6f7785"/>}
            {renderProviderModelSelector(card.provider,card.model,card.id)}
            <View style={s.providerTestRow}>
              <Pressable disabled={!card.apiKey.trim()||(card.provider==='cloudflare'&&!card.accountId.trim())||card.busy} onPress={()=>void testExtraProvider(card.id)} style={[s.providerTestButton,(!card.apiKey.trim()||(card.provider==='cloudflare'&&!card.accountId.trim())||card.busy)&&s.disabled]}>
                {card.busy?<ActivityIndicator size="small" color="#0b0e13"/>:<Text style={s.providerTestButtonText}>PROBAR API</Text>}
              </Pressable>
              <Text style={card.apiKey.trim()?s.onlineText:s.offlineText}>{card.apiKey.trim()?'API configurada':'No hay una API configurada'}</Text>
            </View>
            {!!card.answer&&<Text style={s.providerTestResult} numberOfLines={3}>{card.answer}</Text>}
          </View>;
        })}
        <Pressable onPress={()=>setProviderPickerOpen(true)} style={s.addProviderButton}>
          <Text style={s.addProviderText}>AGREGAR PROVEEDORES</Text><Text style={s.addProviderPlus}>＋</Text>
        </Pressable>
      </ScrollView>
    </View>
  </View>) : null;  const renderTradeModals = () => <>
    {tradeAction?.kind==='edit' && <View style={s.modalBackdrop}>
      <View style={s.modalCard}>
        <Text style={s.modalTitle}>Modificar {tradeAction.field==='price'?'precio de entrada':tradeAction.field==='take_profit_price'?'TP':'SL'}</Text>
        <Text style={s.modalSub}>{tradeAction.instrument||'Instrumento'} · {tradeAction.targetId}</Text>
        <Text style={s.modalLabel}>NUEVO VALOR</Text>
        <TextInput autoFocus keyboardType="decimal-pad" value={tradeAction.value??''} onChangeText={value=>setTradeAction(x=>x?{...x,value}:x)} style={s.modalInput} placeholder="Ej. 1.08500" placeholderTextColor="#6f7785"/>
        <View style={s.modalButtons}><Pressable onPress={()=>setTradeAction(null)} style={s.modalCancel}><Text style={s.modalCancelText}>CANCELAR</Text></Pressable><Pressable onPress={confirmEditInput} style={s.modalConfirm}><Text style={s.modalConfirmText}>CONFIRMAR</Text></Pressable></View>
      </View>
    </View>}
    {providerPickerOpen && <View style={s.modalBackdrop}><View style={[s.modalCard,s.providerPickerCard]}><Text style={s.modalTitle}>AGREGAR PROVEEDOR</Text><Text style={s.modalSub}>Elegí un proveedor o agregá todos sus modelos disponibles.</Text><ScrollView style={s.providerPickerScroll} contentContainerStyle={s.providerPickerContent} showsVerticalScrollIndicator={false}>{(['groq','gemini','nvidia','cloudflare','openrouter'] as AiProvider[]).map(provider=><Pressable key={provider} onPress={()=>addExtraProvider(provider)} style={s.providerChoice}><Text style={s.menuText}>{providerLabel(provider)}</Text><Text style={s.selectArrow}>＋</Text></Pressable>)}<Pressable onPress={()=>addAllExtraProviderModels()} style={s.providerChoice}><Text style={s.menuText}>Agregar todos los modelos</Text><Text style={s.selectArrow}>＋</Text></Pressable><Pressable onPress={clearExtraProviders} style={s.providerChoice}><Text style={[s.menuText,{color:'#e05252',fontWeight:'900'}]}>Eliminar proveedores agregados</Text><Text style={s.selectArrow}>×</Text></Pressable><Pressable onPress={()=>setProviderPickerOpen(false)} style={s.modalCancel}><Text style={s.modalCancelText}>CANCELAR</Text></Pressable></ScrollView></View></View>}
    {tradeConfirm && <View style={s.modalBackdrop}>
      <View style={s.modalCard}>
        {tradeConfirm.kind==='edit' ? <>
          <Text style={s.modalTitle}>Confirmar modificación</Text>
          <Text style={s.modalSub}>Se modificará {tradeConfirm.field==='price'?'el precio de entrada':tradeConfirm.field==='take_profit_price'?'el TP':'el SL'} de</Text>
          <Text style={s.modalBig}>{tradeConfirm.previous||'No disponible'} → {tradeConfirm.value}</Text>
        </> : <>
          <Text style={s.modalTitle}>Cerrar la orden {tradeConfirm.targetId}</Text>
          <Text style={s.modalSub}>PNL actual: {tradeConfirm.target==='position' && tradeConfirm.pnl!==null && tradeConfirm.pnl!==undefined ? `${tradeConfirm.pnl>=0?'+':''}${tradeConfirm.pnl.toFixed(2)}` : 'No disponible'}</Text>
        </>}
        <View style={s.modalButtons}><Pressable disabled={tradeBusy} onPress={()=>setTradeConfirm(null)} style={s.modalCancel}><Text style={s.modalCancelText}>CANCELAR</Text></Pressable><Pressable disabled={tradeBusy} onPress={()=>void executeTradeAction()} style={[s.modalConfirm,tradeBusy&&s.disabled]}>{tradeBusy?<ActivityIndicator color="#0b0e13"/>:<Text style={s.modalConfirmText}>CONFIRMAR</Text>}</Pressable></View>
      </View>
    </View>}
  </>;
  const neuralProviders:NeuralProvider[] = [
    {id:'default-groq',provider:'groq',model:groqModel,apiKey:groqApiKey,accountId:'',default:true,status:groqStatus==='online'?'online':groqStatus==='connecting'?'connecting':'offline'},
    {id:'default-gemini',provider:'gemini',model:geminiModel,apiKey:geminiApiKey,accountId:'',default:true,status:geminiStatus==='online'?'online':geminiStatus==='connecting'?'connecting':'offline'},
    {id:'default-nvidia',provider:'nvidia',model:nvidiaModel,apiKey:nvidiaApiKey,accountId:'',default:true,status:nvidiaStatus==='online'?'online':nvidiaStatus==='connecting'?'connecting':'offline'},
    {id:'default-cloudflare',provider:'cloudflare',model:cloudflareModel,apiKey:cloudflareApiToken,accountId:cloudflareAccountId,default:true,status:cloudflareStatus==='online'?'online':cloudflareStatus==='connecting'?'connecting':'offline'},
    {id:'default-openrouter',provider:'openrouter',model:openrouterModel,apiKey:openrouterApiKey,accountId:'',default:true,status:openrouterStatus==='online'?'online':openrouterStatus==='connecting'?'connecting':'offline'},
    ...extraProviderCards.map(card=>({id:card.id,provider:card.provider,model:card.model,apiKey:card.apiKey,accountId:card.accountId,default:false,status:(card.apiKey?'online':'offline') as NeuralProvider['status']})),
  ];
  const runNeuralProvider:NeuralRunner=async(provider,question)=>{
    if(provider.provider==='groq') return askGroq(provider.apiKey,question,provider.model);
    if(provider.provider==='gemini') return askGemini(provider.apiKey,question,provider.model);
    if(provider.provider==='nvidia') return askNvidia(provider.apiKey,question,provider.model);
    if(provider.provider==='cloudflare') return askCloudflare(provider.apiKey,provider.accountId,question,provider.model);
    return askOpenRouter(provider.apiKey,question,provider.model);
  };
  return <SafeAreaView style={s.safe}>
    {renderAssistantLauncherModal()}{renderProviderSettingsModal()}{renderApiKeysModal()}
    <View style={s.header}><Text style={s.title}>Tinchodoko AI Assistant</Text><View style={[s.dot,status==='online'?s.green:status==='connecting'?s.yellow:s.red]}/></View>
    <View style={s.tabs}>
      <Pressable onPress={()=>{setIntervalMenu(false);setHistoryMenuOpen(false);setHistoryIntervalMenu(false);setScreen('connection');}} style={[s.tab,screen==='connection'&&s.active]}><Text style={s.tabText} adjustsFontSizeToFit minimumFontScale={0.65} numberOfLines={1}>CONEXIÓN</Text></Pressable>
      <Pressable onPress={()=>{setHistoryMenuOpen(false);setHistoryIntervalMenu(false);setScreen('profile');}} style={[s.tab,screen==='profile'&&s.active]}><Text style={s.tabText} adjustsFontSizeToFit minimumFontScale={0.65} numberOfLines={1}>BALANCE</Text></Pressable>
      <Pressable onPress={()=>{setIntervalMenu(false);openHistory();}} style={[s.tab,screen==='history'&&s.active]}><Text style={s.tabText} adjustsFontSizeToFit minimumFontScale={0.65} numberOfLines={1}>HISTORIAL</Text></Pressable>
      <Pressable onPress={()=>{setInstrumentMenuOpen(false);setInstrumentCategoryMenu(false);setScreen('positions');}} style={[s.tab,screen==='positions'&&s.active]}><Text style={s.tabText} adjustsFontSizeToFit minimumFontScale={0.65} numberOfLines={1}>POSICIONES</Text></Pressable>
      <Pressable onPress={()=>{setInstrumentMenuOpen(false);setInstrumentCategoryMenu(false);setScreen('market');}} style={[s.tab,screen==='market'&&s.active]}><Image source={require('./assets/velas.png')} style={s.tabIcon} resizeMode="contain"/></Pressable>
      <Pressable onPress={()=>{setIntervalMenu(false);setHistoryMenuOpen(false);setHistoryIntervalMenu(false);setScreen('neural');}} style={[s.tab,screen==='neural'&&s.active]}><Image source={require('./assets/neurona.png')} style={s.tabIcon} resizeMode="contain"/></Pressable>
      <Pressable onPress={()=>{setIntervalMenu(false);setHistoryMenuOpen(false);setHistoryIntervalMenu(false);setScreen('app');}} style={[s.tab,screen==='app'&&s.active]}><Text style={s.tabText} adjustsFontSizeToFit minimumFontScale={0.65} numberOfLines={1}>APP</Text></Pressable>
    </View>

    <View style={{flex:1,display:screen==='neural'?'flex':'none'}}>
      <NeuralScreen key={neuralScreenKey} providers={neuralProviders} runner={runNeuralProvider} accountId={c.accountId} credentials={c} accessPoint={accessPoint} autoTradingEnabled={autoOperationEnabled&&autoOperationAccountId===c.accountId} appIsActive={appIsActive} onOpenProviderSettings={()=>setProviderSettingsOpen(true)}/>
    </View>

    {screen==='connection' ? <ScrollView contentContainerStyle={s.content} onTouchStart={handleSwipeStart} onTouchEnd={handleSwipeEnd}>
      <View style={s.connectionTitleRow}>
        <Text style={s.h1}>Conexión</Text>
        <Pressable onPress={()=>void saveExnessCredentials()} style={s.saveCredentialsButton} accessibilityLabel="Guardar credenciales de Exness">
          <Text style={s.saveCredentialsIcon}>▣</Text>
        </Pressable>
      </View>
      <Text style={s.sub}>Credenciales para conexión con Exness.</Text>
      {field('GATEWAY URL','gatewayUrl')}
      {field('API KEY','apiKey',true,apiVisible,()=>setApiVisible(!apiVisible))}
      {field('SECRET','secret',true,secretVisible,()=>setSecretVisible(!secretVisible))}
      {field('ACCOUNT','accountId')}
      <Pressable disabled={busy} onPress={()=>void connect()} style={[s.button,busy&&s.disabled]}>{busy?<ActivityIndicator/>:<Text style={s.buttonText}>CONECTAR</Text>}</Pressable>
      <Text style={status==='online'?s.onlineText:s.offlineText}>Estado: {status}</Text>
      {status==='online'&&!!accessPoint&&<Text style={s.ap}>URL DE ACCESS POINT: {accessPoint}</Text>}

    </ScrollView>  : screen==='profile' ? <ScrollView contentContainerStyle={s.content} onTouchStart={e=>{handleSwipeStart(e);setIntervalMenu(false);}} onTouchEnd={handleSwipeEnd}>
      <Text style={s.h1}>BALANCE</Text>
      <View style={s.card}>
        <Info label="ACCOUNT" value={c.accountId||'—'}/>
        <Info label="BALANCE" value={balance}/>
        <Info label="EQUITY" value={equity}/> 
      <Info label="GANANCIA / PÉRDIDA" value={pnlValue===null?'—':`${pnlValue>=0?'+':''}${pnlValue.toFixed(2)}`} valueStyle={pnlValue===null?undefined:pnlValue>=0?s.pnlPositive:s.pnlNegative}/>
        <Info label="USED MARGIN" value={usedMargin}/>
      </View>
      <Pressable disabled={busy} onPress={()=>refresh(false)} style={[s.refresh,busy&&s.disabled]}>{busy?<ActivityIndicator/>:<Text style={s.refreshText}>↻  CONSULTAR BALANCE</Text>}</Pressable>
      <View style={s.intervalCard}>
        <View style={s.intervalHeader}>
          <Text style={s.meta}>AUTORREFRESCO</Text>
          <Pressable onPress={()=>{const next=!autoRefresh;autoRefreshRef.current=next;setAutoRefresh(next);}} style={s.clockButton}>
            <Text style={autoRefresh?s.clockOn:s.clockOff}>{autoRefresh?'◷':'✕'}</Text>
          </Pressable>
        </View>
        <Text style={s.intervalTitle}>Coloca el intervalo</Text>
        <Pressable onPress={()=>setIntervalMenu(!intervalMenu)} style={s.select}>
          <Text style={s.selectText}>{intervalValue} {intervalUnit}</Text><Text style={s.selectArrow}>{intervalMenu?'▲':'▼'}</Text>
        </Pressable>
        {intervalMenu && <View style={s.menu}>
          <Pressable onPress={()=>{setIntervalUnit('seconds');setIntervalValue(Math.min(intervalValue,60));setIntervalMenu(false);}} style={s.menuItem}><Text style={s.menuText}>seconds</Text></Pressable>
          <Pressable onPress={()=>{setIntervalUnit('minutes');setIntervalValue(Math.min(Math.max(intervalValue,1),10));setIntervalMenu(false);}} style={s.menuItem}><Text style={s.menuText}>minutes</Text></Pressable>
        </View>}
        <View style={s.sliderRow}>
          <Text style={s.sliderMin}>{intervalUnit==='seconds'?'05S':'1M'}</Text>
          <View
            ref={sliderTrackRef}
            style={[s.sliderTrack,s.sliderEnabled]}
            onLayout={e=>{setSliderWidth(e.nativeEvent.layout.width);sliderTrackRef.current?.measureInWindow(x=>setSliderLeft(x));}}
            onStartShouldSetResponder={()=>true}
            onMoveShouldSetResponder={()=>true}
            onResponderGrant={e=>{swipeStart.current=null;setSliderFromLocation(e.nativeEvent.pageX,sliderWidth);}}
            onResponderMove={e=>setSliderFromLocation(e.nativeEvent.pageX,sliderWidth)}
          >
            <View style={s.sliderRail}/>
            <View style={[s.sliderFill,{width:sliderThumbPosition-9}]}/>
            <View style={[s.sliderThumb,{left:sliderThumbPosition}]}/>
          </View>
          <Text style={s.sliderMax}>{intervalUnit==='seconds'?'60S':'10M'}</Text>
        </View>
        <Text style={s.intervalValue}>Seleccionado: {intervalLabel} · {autoRefresh?'activo':'desactivado'}</Text>
      </View>
      <Pressable disabled={savingInterval} onPress={saveSelectedInterval} style={[s.saveIntervalButton,savingInterval&&s.disabled]}>
        {savingInterval?<ActivityIndicator/>:<Text style={s.saveIntervalText}>GUARDAR INTERVALO</Text>}
      </Pressable>

      <Text style={s.meta}>ÚLTIMA ACTUALIZACIÓN</Text><Text style={s.time}>{dateText(last)}</Text>
      <Text style={autoRefresh?s.onlineText:s.offlineText}>{autoRefresh?'SINCRONIZACIÓN AUTOMÁTICA ACTIVADA':'SINCRONIZACIÓN AUTOMÁTICA DETENIDA'}</Text>
      <Text style={status==='online'?s.onlineText:s.offlineText}>Estado: {status}</Text>
    </ScrollView>  : screen==='positions' ? <ScrollView contentContainerStyle={s.content} onTouchStart={handleSwipeStart} onTouchEnd={handleSwipeEnd}>
      <Text style={s.h1}>POSICIONES</Text><Text style={s.sub}>Ejecutá órdenes a mercado o límite con instrumentos habilitados para tu cuenta Exness.</Text>
      <View style={s.card}>
        <Text style={s.label}>CATEGORÍA DE INSTRUMENTOS</Text>
        <Pressable onPress={()=>{setInstrumentCategoryMenu(v=>!v);setInstrumentMenuOpen(false);}} style={s.select}><Text style={s.selectText}>{positionCategory}</Text><Text style={s.selectArrow}>{instrumentCategoryMenu?'▲':'▼'}</Text></Pressable>
        {instrumentCategoryMenu&&<View style={s.menu}>{(['Crypto','Forex','Favorites'] as const).map(category=><Pressable key={category} onPress={()=>setPositionCategoryAndClear(category)} style={s.menuItem}><Text style={s.menuText}>{category}</Text></Pressable>)}</View>}
        <Pressable disabled={instrumentLoading||!instrumentList.length} onPress={()=>{setInstrumentMenuOpen(v=>!v);setInstrumentCategoryMenu(false);}} style={[s.select,(instrumentLoading||!instrumentList.length)&&s.disabled]}><Text style={s.selectText}>{instrumentLoading?'CARGANDO INSTRUMENTOS...':selectedInstrument||'SELECCIONAR PAR'}</Text><Text style={s.selectArrow}>{instrumentMenuOpen?'▲':'▼'}</Text></Pressable>
        {instrumentMenuOpen&&<View style={s.menu}>{filteredPositionInstruments.length?filteredPositionInstruments.map(symbol=><Pressable key={symbol} onPress={()=>{setSelectedInstrument(symbol);setInstrumentMenuOpen(false);setTick(null);}} style={s.menuItem}><View style={s.instrumentOption}><PairIdentity instrument={symbol}/><Text style={s.menuText}>›</Text></View></Pressable>):<Text style={s.menuEmpty}>No hay instrumentos de esta categoría disponibles para esta cuenta Exness.</Text>}</View>}
        {instrumentError!==''&&<Text style={s.offlineText}>{instrumentError}</Text>}
        <View style={s.quoteCard}>
          <View style={s.selectedPairHeader}>
            <PairIdentity instrument={selectedInstrument||'—'}/>
            {selectedInstrument&&<View style={s.selectedPairActions}>
              <Pressable onPress={()=>toggleFavorite(selectedInstrument)} style={s.iconButton}><Text style={s.favoriteIcon}>{favoriteInstruments.includes(selectedInstrument)?'★':'☆'}</Text></Pressable>
              <Pressable onPress={()=>setSelectedInstrument('')} style={s.iconButton}><Text style={s.removePairIcon}>×</Text></Pressable>
            </View>}
          </View>
          <Info label="PRECIO ACTUAL" value={tick?((tick.bid+tick.ask)/2).toFixed(instrumentConditions?.point_digits??5):'Esperando cotización...'}/>
          <View style={s.quoteRow}><View style={s.quoteSide}><Text style={s.infoLabel}>BID</Text><Text style={s.bidText}>{tick?tick.bid.toFixed(instrumentConditions?.point_digits??5):'—'}</Text></View><View style={s.quoteSide}><Text style={s.infoLabel}>ASK</Text><Text style={s.askText}>{tick?tick.ask.toFixed(instrumentConditions?.point_digits??5):'—'}</Text></View></View>
          <Info label="SPREAD" value={tick?formatSpread(selectedInstrument,tick.bid,tick.ask,instrumentConditions?.point_digits??5):'—'}/>
        </View>
      </View>
      <View style={s.orderTabs}>
        <Pressable onPress={()=>setOrderPanel('market')} style={[s.orderTab,orderPanel==='market'&&s.orderTabSelected]}><Text style={[s.orderTabText,orderPanel==='market'&&s.orderTabTextSelected]}>MARKET ORDER</Text></Pressable>
        <Pressable onPress={()=>setOrderPanel('limit')} style={[s.orderTab,orderPanel==='limit'&&s.orderTabSelected]}><Text style={[s.orderTabText,orderPanel==='limit'&&s.orderTabTextSelected]}>LIMIT ORDER</Text></Pressable>
      </View>
      {orderPanel==='market'?      <View style={s.card}>
        <Text style={s.orderTitle}>MARKET ORDER</Text><Text style={s.label}>VOLUMEN (LOTES) · {marketVolume}</Text>
        <View ref={marketVolumeSliderRef} style={s.volumeSliderTrack} onLayout={e=>{setMarketVolumeSliderWidth(e.nativeEvent.layout.width);marketVolumeSliderRef.current?.measureInWindow(x=>setMarketVolumeSliderLeft(x));}} onStartShouldSetResponder={()=>true} onMoveShouldSetResponder={()=>true} onResponderGrant={e=>setVolumeFromLocation(e.nativeEvent.pageX,marketVolumeSliderWidth,marketVolumeSliderLeft,setMarketVolume)} onResponderMove={e=>setVolumeFromLocation(e.nativeEvent.pageX,marketVolumeSliderWidth,marketVolumeSliderLeft,setMarketVolume)}>
          <View style={s.sliderRail}/><View style={[s.sliderFill,{width:volumeThumbPosition(marketVolume,marketVolumeSliderWidth)-9}]}/><View style={[s.sliderThumb,{left:volumeThumbPosition(marketVolume,marketVolumeSliderWidth)}]}/>
        </View><View style={s.volumeScale}><Text style={s.sliderMin}>0.01</Text><Text style={s.sliderMax}>1.00</Text></View>
        <View style={s.directionRow}><Pressable onPress={()=>setMarketDirection('buy')} style={[s.directionButton,marketDirection==='buy'&&s.buySelected]}><Text style={s.buyText}>BUY / LONG</Text></Pressable><Pressable onPress={()=>setMarketDirection('sell')} style={[s.directionButton,marketDirection==='sell'&&s.sellSelected]}><Text style={s.sellText}>SELL / SHORT</Text></Pressable></View>
        <Text style={s.buyText}>TAKE PROFIT</Text><TextInput value={marketTakeProfit} onChangeText={setMarketTakeProfit} keyboardType="decimal-pad" placeholder="Precio TP (opcional)" placeholderTextColor="#707988" style={s.orderInput}/>
        <Text style={s.sellText}>STOP LOSS</Text><TextInput value={marketStopLoss} onChangeText={setMarketStopLoss} keyboardType="decimal-pad" placeholder="Precio SL (opcional)" placeholderTextColor="#707988" style={s.orderInput}/>
        <Pressable disabled={positionSubmitting||!tick||tickStatus!=='online'} onPress={()=>void submitMarketOrder()} style={[s.marketButton,(positionSubmitting||!tick||tickStatus!=='online')&&s.disabled]}>{positionSubmitting?<ActivityIndicator color="#fff"/>:<Text style={s.marketButtonText}>ABRIR MARKET ORDER</Text>}</Pressable>
      </View>
:      <View style={s.card}>
        <Text style={s.orderTitle}>LIMIT ORDER</Text><Text style={s.label}>ENTRY PRICE</Text><TextInput value={limitEntryPrice} onChangeText={setLimitEntryPrice} keyboardType="decimal-pad" placeholder="Precio de entrada" placeholderTextColor="#707988" style={s.orderInput}/>
        <Text style={s.label}>VOLUMEN (LOTES) · {limitVolume}</Text>
        <View ref={limitVolumeSliderRef} style={s.volumeSliderTrack} onLayout={e=>{setLimitVolumeSliderWidth(e.nativeEvent.layout.width);limitVolumeSliderRef.current?.measureInWindow(x=>setLimitVolumeSliderLeft(x));}} onStartShouldSetResponder={()=>true} onMoveShouldSetResponder={()=>true} onResponderGrant={e=>setVolumeFromLocation(e.nativeEvent.pageX,limitVolumeSliderWidth,limitVolumeSliderLeft,setLimitVolume)} onResponderMove={e=>setVolumeFromLocation(e.nativeEvent.pageX,limitVolumeSliderWidth,limitVolumeSliderLeft,setLimitVolume)}>
          <View style={s.sliderRail}/><View style={[s.sliderFill,{width:volumeThumbPosition(limitVolume,limitVolumeSliderWidth)-9}]}/><View style={[s.sliderThumb,{left:volumeThumbPosition(limitVolume,limitVolumeSliderWidth)}]}/>
        </View><View style={s.volumeScale}><Text style={s.sliderMin}>0.01</Text><Text style={s.sliderMax}>1.00</Text></View>
        <View style={s.directionRow}><Pressable onPress={()=>setLimitDirection('buy')} style={[s.directionButton,limitDirection==='buy'&&s.buySelected]}><Text style={s.buyText}>BUY / LONG</Text></Pressable><Pressable onPress={()=>setLimitDirection('sell')} style={[s.directionButton,limitDirection==='sell'&&s.sellSelected]}><Text style={s.sellText}>SELL / SHORT</Text></Pressable></View>
        <Text style={s.buyText}>TAKE PROFIT</Text><TextInput value={limitTakeProfit} onChangeText={setLimitTakeProfit} keyboardType="decimal-pad" placeholder="Precio TP (opcional)" placeholderTextColor="#707988" style={s.orderInput}/>
        <Text style={s.sellText}>STOP LOSS</Text><TextInput value={limitStopLoss} onChangeText={setLimitStopLoss} keyboardType="decimal-pad" placeholder="Precio SL (opcional)" placeholderTextColor="#707988" style={s.orderInput}/>
        <Pressable disabled={positionSubmitting} onPress={()=>void submitLimitOrder()} style={[s.limitButton,positionSubmitting&&s.disabled]}>{positionSubmitting?<ActivityIndicator color="#0b0e13"/>:<Text style={s.limitButtonText}>ABRIR LIMIT ORDER</Text>}</Pressable>
      </View>
}    </ScrollView> : screen==='market' ? <MarketDataScreen credentials={c} accessPoint={accessPoint} instruments={instrumentList} selectedInstrument={selectedInstrument} onSelectInstrument={setSelectedInstrument}/> : screen==='neural' ? null : screen==='history' ? <ScrollView contentContainerStyle={s.content} onTouchStart={handleSwipeStart} onTouchEnd={handleSwipeEnd}>
      <Text style={s.h1}>HISTORIAL</Text><Text style={s.sub}>Consultá las posiciones activas, órdenes pendientes y operaciones pasadas de tu cuenta.</Text>
      <Text style={s.label}>SELECCIONE SU PAR</Text>
      <Pressable disabled={!historyData||historyLoading} onPress={()=>setHistoryMenuOpen(!historyMenuOpen)} style={[s.select,(!historyData||historyLoading)&&s.disabled]}><Text style={s.selectText}>{historyPair==='*'?'MOSTRAR TODO':historyPair||'MOSTRAR TODO'}</Text><Text style={s.selectArrow}>{historyMenuOpen?'▲':'▼'}</Text></Pressable>
      {historyMenuOpen&&<View style={s.menu}>
        <Pressable onPress={()=>{setHistoryPair('*');setHistoryMenuOpen(false);}} style={s.menuItem}><Text style={s.menuText}>MOSTRAR TODO</Text></Pressable>
        {historySymbols.length===0?<Text style={s.menuEmpty}>Buscando pares disponibles...</Text>:historySymbols.map(symbol=><Pressable key={symbol} onPress={()=>{setHistoryPair(symbol);setHistoryMenuOpen(false);}} style={s.menuItem}><Text style={s.menuText}>{symbol}</Text></Pressable>)}
      </View>}
      <View style={s.historyModes}>
        <Pressable onPress={()=>{setHistoryMode('active');setHistoryError('');setHistoryMenuOpen(false);}} style={[s.historyMode,historyMode==='active'&&s.historyModeSelected]}><Text style={[s.historyModeText,historyMode==='active'&&s.historyModeTextSelected]}>ACTIVAS</Text></Pressable>
        <Pressable onPress={()=>{setHistoryMode('past');setHistoryError('');setHistoryMenuOpen(false);}} style={[s.historyMode,historyMode==='past'&&s.historyModeSelected]}><Text style={[s.historyModeText,historyMode==='past'&&s.historyModeTextSelected]}>PASADAS</Text></Pressable>
      </View>
      <Pressable disabled={historyLoading} onPress={()=>void loadHistory(historyMode)} style={[s.refresh,historyLoading&&s.disabled]}>{historyLoading?<ActivityIndicator/>:<Text style={s.refreshText}>↻  ACTUALIZAR HISTORIAL</Text>}</Pressable>
      <View style={s.intervalCard}>
        <View style={s.intervalHeader}><Text style={s.meta}>AUTORREFRESCO</Text><Pressable onPress={()=>{const next=!historyAutoRefresh;historyAutoRefreshRef.current=next;setHistoryAutoRefresh(next);}} style={s.clockButton}><Text style={historyAutoRefresh?s.clockOn:s.clockOff}>{historyAutoRefresh?'◷':'✕'}</Text></Pressable></View>
        <Text style={s.intervalTitle}>Coloca el intervalo</Text>
        <Pressable onPress={()=>setHistoryIntervalMenu(!historyIntervalMenu)} style={s.select}><Text style={s.selectText}>{historyIntervalValue} {historyIntervalUnit}</Text><Text style={s.selectArrow}>{historyIntervalMenu?'▲':'▼'}</Text></Pressable>
        {historyIntervalMenu&&<View style={s.menu}>
          <Pressable onPress={()=>{setHistoryIntervalUnit('seconds');setHistoryIntervalValue(Math.min(historyIntervalValue,60));setHistoryIntervalMenu(false);}} style={s.menuItem}><Text style={s.menuText}>seconds</Text></Pressable>
          <Pressable onPress={()=>{setHistoryIntervalUnit('minutes');setHistoryIntervalValue(Math.min(Math.max(historyIntervalValue,1),10));setHistoryIntervalMenu(false);}} style={s.menuItem}><Text style={s.menuText}>minutes</Text></Pressable>
        </View>}
        <View style={s.sliderRow}><Text style={s.sliderMin}>{historyIntervalUnit==='seconds'?'05S':'1M'}</Text>
          <View ref={historySliderTrackRef} style={[s.sliderTrack,s.sliderEnabled]}
            onLayout={e=>{setHistorySliderWidth(e.nativeEvent.layout.width);historySliderTrackRef.current?.measureInWindow(x=>setHistorySliderLeft(x));}}
            onStartShouldSetResponder={()=>true} onMoveShouldSetResponder={()=>true}
            onResponderGrant={e=>{swipeStart.current=null;setHistorySliderFromLocation(e.nativeEvent.pageX,historySliderWidth);}} onResponderMove={e=>setHistorySliderFromLocation(e.nativeEvent.pageX,historySliderWidth)}>
            <View style={s.sliderRail}/><View style={[s.sliderFill,{width:historySliderThumbPosition-9}]}/><View style={[s.sliderThumb,{left:historySliderThumbPosition}]}/>
          </View><Text style={s.sliderMax}>{historyIntervalUnit==='seconds'?'60S':'10M'}</Text>
        </View>
        <Text style={s.intervalValue}>Seleccionado: {historyIntervalLabel} · {historyAutoRefresh?'activo':'desactivado'}</Text>
      </View>
      <Pressable disabled={historySavingInterval} onPress={saveHistoryInterval} style={[s.saveIntervalButton,historySavingInterval&&s.disabled]}>{historySavingInterval?<ActivityIndicator/>:<Text style={s.saveIntervalText}>GUARDAR INTERVALO</Text>}</Pressable>
      <Text style={historyAutoRefresh?historyStatus==='online'?s.onlineText:s.offlineText:s.offlineText}>{historyAutoRefresh?'SINCRONIZACIÓN AUTOMÁTICA ACTIVADA':'SINCRONIZACIÓN AUTOMÁTICA DETENIDA'}</Text>
      <Text style={s.meta}>ÚLTIMA ACTUALIZACIÓN</Text><Text style={s.time}>{dateText(historyLastSync)}</Text>
      <Text style={historyStatus==='online'?s.onlineText:s.offlineText}>Estado: {historyStatus}</Text>
      {historyLoading&&<ActivityIndicator color="#fff"/>}{!!historyError&&<Text style={s.offlineText}>{historyError}</Text>}
      {!historyLoading&&!historyError&&(!historyData||!historyPair)&&<Text style={s.emptyHistory}>Seleccioná un par o MOSTRAR TODO para visualizar las órdenes.</Text>}
      {!!historyData&&!!historyPair&&historyMode==='active'&&<>
        <Pressable onPress={()=>setPositionsExpanded(v=>!v)} style={s.historySectionToggle}><Text style={s.historySection}>POSICIONES ABIERTAS ({selectedActivePositions.length})</Text><Text style={s.sectionChevron}>{positionsExpanded?'⌄':'›'}</Text></Pressable>
        {positionsExpanded&&(selectedActivePositions.length===0?<Text style={s.emptyHistory}>No hay posiciones abiertas para este par.</Text>:selectedActivePositions.map((item,index)=>{
          const buy=String(item.direction??'').toLowerCase()==='buy'; const sltp=historyData.activeOrders.find(o=>String(o.position_id??'')===String(item.position_id??'')&&String(o.order_type??'').toLowerCase()==='sltp');
          return <View key={String(item.position_id??index)} style={s.historyCard}>
            <View style={s.historyCardHeader}><PairIdentity instrument={historyValue(item,'instrument','')}/><Text style={buy?s.pnlPositive:s.pnlNegative}>{buy?'BUY':'SELL'}</Text></View>
            <Info label="ID POSICIÓN" value={historyValue(item,'position_id')}/><Info label="VOLUMEN" value={historyValue(item,'volume')}/><Info label="PRECIO DE APERTURA" value={historyValue(item,'open_price')}/><Info label="ESTADO" value={historyValue(item,'state')}/>
            <View style={s.editableRow}><Text style={s.infoLabel}>STOP LOSS</Text><View style={s.editableValue}><Text style={s.infoValue}>{configuredPrice(sltp,'stop_loss_price')}</Text><Pressable onPress={()=>beginEdit('position',String(sltp?.order_id??''),'stop_loss_price',configuredPrice(sltp,'stop_loss_price'),String(item.instrument??''),'take_profit_price',configuredPrice(sltp,'take_profit_price'),String(item.position_id??''),Number(item.open_price??0))}><Text style={s.pencil}>✎</Text></Pressable></View></View>
            <View style={s.editableRow}><Text style={s.infoLabel}>TAKE PROFIT</Text><View style={s.editableValue}><Text style={s.infoValue}>{configuredPrice(sltp,'take_profit_price')}</Text><Pressable onPress={()=>beginEdit('position',String(sltp?.order_id??''),'take_profit_price',configuredPrice(sltp,'take_profit_price'),String(item.instrument??''),'stop_loss_price',configuredPrice(sltp,'stop_loss_price'),String(item.position_id??''),Number(item.open_price??0))}><Text style={s.pencil}>✎</Text></Pressable></View></View>
            <Info label="APERTURA" value={historyDate(item,'create_time')}/>
            <View style={s.cardActionRow}><Pressable onPress={()=>beginClose('position',String(item.position_id??''),String(item.instrument??''),null)} style={s.closeButton}><Text style={s.closeButtonText}>✕</Text></Pressable></View>
          </View>;
        }))}
        <Pressable onPress={()=>setPendingExpanded(v=>!v)} style={s.historySectionToggle}><Text style={s.historySection}>ÓRDENES PENDIENTES ({selectedActiveOrders.length})</Text><Text style={s.sectionChevron}>{pendingExpanded?'⌄':'›'}</Text></Pressable>
        {pendingExpanded&&(selectedActiveOrders.length===0?<Text style={s.emptyHistory}>No hay órdenes pendientes para este par.</Text>:selectedActiveOrders.map((item,index)=><View key={String(item.order_id??index)} style={s.historyCard}>
          <View style={s.historyCardHeader}><PairIdentity instrument={historyValue(item,'instrument','')}/><Text style={s.pendingText}>PENDIENTE</Text></View>
          <Info label="ID ORDEN" value={historyValue(item,'order_id')}/><Info label="TIPO" value={historyValue(item,'order_type')}/><Info label="DIRECCIÓN" value={historyValue(item,'direction')}/><Info label="VOLUMEN" value={historyValue(item,'volume')}/><View style={s.editableRow}><Text style={s.infoLabel}>PRECIO DE ENTRADA</Text><View style={s.editableValue}><Text style={s.infoValue}>{historyValue(item,'price')}</Text><Pressable onPress={()=>beginEdit('order',String(item.order_id??''),'price',historyValue(item,'price'),String(item.instrument??''))}><Text style={s.pencil}>✎</Text></Pressable></View></View>
          <View style={s.editableRow}><Text style={s.infoLabel}>STOP LOSS</Text><View style={s.editableValue}><Text style={s.infoValue}>{configuredPrice(item,'stop_loss_price')}</Text><Pressable onPress={()=>beginEdit('order',String(item.order_id??''),'stop_loss_price',historyValue(item,'stop_loss_price'),String(item.instrument??''),'take_profit_price',historyValue(item,'take_profit_price'))}><Text style={s.pencil}>✎</Text></Pressable></View></View>
          <View style={s.editableRow}><Text style={s.infoLabel}>TAKE PROFIT</Text><View style={s.editableValue}><Text style={s.infoValue}>{configuredPrice(item,'take_profit_price')}</Text><Pressable onPress={()=>beginEdit('order',String(item.order_id??''),'take_profit_price',historyValue(item,'take_profit_price'),String(item.instrument??''),'stop_loss_price',historyValue(item,'stop_loss_price'))}><Text style={s.pencil}>✎</Text></Pressable></View></View>
          <Info label="CREADA" value={historyDate(item,'create_time')}/>
          <View style={s.cardActionRow}><Pressable onPress={()=>beginClose('order',String(item.order_id??''),String(item.instrument??''),null)} style={s.closeButton}><Text style={s.closeButtonText}>✕</Text></Pressable></View>
        </View>))}
      </>}
      {!!historyData&&!!historyPair&&historyMode==='past'&&<>
        <Text style={s.historySection}>ÓRDENES FINALIZADAS ({selectedPastOrders.length})</Text>
        {selectedPastOrders.length===0?<Text style={s.emptyHistory}>No hay órdenes pasadas para este par en el período permitido por Exness.</Text>:<>
          <Pressable onPress={()=>setBuyOrdersExpanded(v=>!v)} style={s.historySectionToggle}><Text style={s.historySection}>ÓRDENES BUY ({pastOrderGroups.buy.length})</Text><Text style={s.sectionChevron}>{buyOrdersExpanded?'⌄':'›'}</Text></Pressable>
          {buyOrdersExpanded&&(pastOrderGroups.buy.length?pastOrderGroups.buy.slice().reverse().map(renderPastOrderCard):<Text style={s.emptyHistory}>No hay órdenes BUY finalizadas.</Text>)}
          <Pressable onPress={()=>setSellOrdersExpanded(v=>!v)} style={s.historySectionToggle}><Text style={s.historySection}>ÓRDENES SELL ({pastOrderGroups.sell.length})</Text><Text style={s.sectionChevron}>{sellOrdersExpanded?'⌄':'›'}</Text></Pressable>
          {sellOrdersExpanded&&(pastOrderGroups.sell.length?pastOrderGroups.sell.slice().reverse().map(renderPastOrderCard):<Text style={s.emptyHistory}>No hay órdenes SELL finalizadas.</Text>)}
          <Pressable onPress={()=>setCancelledOrdersExpanded(v=>!v)} style={s.historySectionToggle}><Text style={s.historySection}>ÓRDENES CANCELADAS ({pastOrderGroups.cancelled.length})</Text><Text style={s.sectionChevron}>{cancelledOrdersExpanded?'⌄':'›'}</Text></Pressable>
          {cancelledOrdersExpanded&&(pastOrderGroups.cancelled.length?pastOrderGroups.cancelled.slice().reverse().map(renderPastOrderCard):<Text style={s.emptyHistory}>No hay órdenes canceladas.</Text>)}
        </>}
      </>}
    </ScrollView> : <ScrollView contentContainerStyle={s.content} onTouchStart={handleSwipeStart} onTouchEnd={handleSwipeEnd}>
      <Text style={s.h1}>APP</Text>
      <View style={s.card}>
        <Info label="NOMBRE DE APP" value={BUILD_INFO.appName}/>
        <Info label="NOMBRE DE PAQUETE" value={BUILD_INFO.packageName}/>
        <Info label="FIRMA DE APP" value={BUILD_INFO.signature}/>
        <Info label="VERSION ACTUAL" value={`V${BUILD_INFO.build}`}/>
        <Info label="ULTIMA VERSION" value={latestVersion || 'No comprobada'}/>
      </View>
      <Pressable disabled={checkingUpdate||downloadingUpdate} onPress={latestBuild!==null && latestBuild>Number(BUILD_INFO.build) ? updateApp : checkUpdate} style={[s.button,(checkingUpdate||downloadingUpdate)&&s.disabled]}>
        {checkingUpdate||downloadingUpdate ? <ActivityIndicator/> : <Text style={s.buttonText}>{downloadingUpdate ? 'DESCARGANDO APK...' : latestBuild!==null && latestBuild>Number(BUILD_INFO.build) ? 'ACTUALIZAR APP' : 'BUSCAR ACTUALIZACIÓN'}</Text>}
      </Pressable>
      <Pressable onPress={()=>Linking.openURL(RELEASES_URL)} style={s.githubButton}>
        <Image source={{uri:'https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png'}} style={s.githubLogo}/>
        <Text style={s.githubText}>GITHUB</Text>
        <Text style={s.githubVersion}>V{BUILD_INFO.build}</Text>
      </Pressable>
      <Text style={s.meta}>REGISTRO DE CAMBIOS</Text>
      <View style={s.buildFilterRow}>
        <Pressable onPress={()=>toggleBuildFilter('cancelled')} style={[s.buildFilterButton,buildFilters.cancelled&&s.buildFilterCancelledOn]}>
          <Text style={[s.buildFilterIcon,s.buildFilterCancelledText]}>−</Text>
        </Pressable>
        <Pressable onPress={()=>toggleBuildFilter('failed')} style={[s.buildFilterButton,buildFilters.failed&&s.buildFilterFailedOn]}>
          <Text style={[s.buildFilterIcon,s.buildFilterFailedText]}>✕</Text>
        </Pressable>
        <Pressable onPress={()=>toggleBuildFilter('success')} style={[s.buildFilterButton,buildFilters.success&&s.buildFilterSuccessOn]}>
          <Text style={[s.buildFilterIcon,s.buildFilterSuccessText]}>✓</Text>
        </Pressable>
      </View>
      <View style={s.buildHistory}>
        {buildRunsLoading?<View style={{alignItems:'center',paddingVertical:18,gap:8}}><ActivityIndicator color="#fff"/><Text style={s.buildDescription}>CARGANDO HISTORIAL DE BUILDS...</Text></View>:filteredBuildRuns.length===0?<Text style={s.buildDescription}>No hay builds que coincidan con los filtros seleccionados.</Text>:<>
          {filteredBuildRuns.map(run=><View key={'build-'+run.run_number} style={s.buildCard}>
            <Text style={run.conclusion==='success'?s.buildSuccess:run.conclusion==='failure'||run.conclusion==='timed_out'?s.buildFailure:s.buildPending}>#V{run.run_number}</Text>
            <Text style={s.buildDescription}>{run.display_title}</Text>
          </View>)}
        </>}
      </View>
    </ScrollView>}
  {renderTradeModals()}
  </SafeAreaView>;
}

function Info({label,value,valueStyle}:{label:string,value:string,valueStyle?:TextStyle}) {
  return <View style={s.info}><Text style={s.infoLabel}>{label}</Text><Text style={[s.infoValue,valueStyle]}>{value}</Text></View>;
}

const s=StyleSheet.create({
 safe:{flex:1,backgroundColor:'#0b0e13'},header:{height:68,paddingHorizontal:20,flexDirection:'row',alignItems:'center',justifyContent:'space-between',borderBottomWidth:1,borderBottomColor:'#252b35'},
 title:{color:'#fff',fontSize:18,fontWeight:'800'},dot:{width:12,height:12,borderRadius:6},green:{backgroundColor:'#28d17c'},yellow:{backgroundColor:'#f0b429'},red:{backgroundColor:'#e05252'},
 tabs:{flexDirection:'row',borderBottomWidth:1,borderBottomColor:'#252b35'},tab:{flex:1,paddingHorizontal:1,paddingVertical:10,alignItems:'center',justifyContent:'center',minWidth:0},active:{borderBottomWidth:2,borderBottomColor:'#fff'},marketTabIcon:{height:22,width:30,flexDirection:'row',alignItems:'center',justifyContent:'center',gap:4},marketCandleGreenWick:{position:'absolute',left:7,width:2,height:20,backgroundColor:'#28d17c'},marketCandleGreen:{width:7,height:11,backgroundColor:'#28d17c',borderRadius:1,marginTop:2},marketCandleRedWick:{position:'absolute',right:7,width:2,height:20,backgroundColor:'#e05252'},marketCandleRed:{width:7,height:14,backgroundColor:'#e05252',borderRadius:1,marginTop:-2},neuronTabIcon:{height:22,width:30,position:'relative'},neuronDot1:{position:'absolute',left:3,top:8,width:6,height:6,borderRadius:3,backgroundColor:'#28d17c'},neuronDot2:{position:'absolute',right:4,top:3,width:6,height:6,borderRadius:3,backgroundColor:'#7ea7ff'},neuronDot3:{position:'absolute',right:7,bottom:2,width:6,height:6,borderRadius:3,backgroundColor:'#e05252'},neuronLine1:{position:'absolute',left:7,top:7,width:15,height:1,backgroundColor:'#697386',transform:[{rotate:'-18deg'}]},neuronLine2:{position:'absolute',left:8,top:13,width:13,height:1,backgroundColor:'#697386',transform:[{rotate:'25deg'}]},tabText:{color:'#dce1e9',fontWeight:'800',fontSize:10,letterSpacing:-0.25,includeFontPadding:false,textAlign:'center'},tabIcon:{width:24,height:24,maxWidth:'100%'},
 content:{padding:22,gap:15},connectionTitleRow:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},h1:{color:'#fff',fontSize:26,fontWeight:'900'},saveCredentialsButton:{width:52,height:44,borderRadius:9,borderWidth:1,borderColor:'#3b4350',backgroundColor:'#151a22',alignItems:'center',justifyContent:'center',marginLeft:16},saveCredentialsIcon:{color:'#fff',fontSize:24,fontWeight:'900',lineHeight:26},sub:{color:'#9da6b5',lineHeight:21},field:{gap:7},label:{color:'#c8ced8',fontSize:12,fontWeight:'800'},
 row:{flexDirection:'row',backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:10},input:{flex:1,color:'#fff',padding:13,minHeight:48},eye:{width:48,alignItems:'center',justifyContent:'center'},
 button:{minHeight:50,borderRadius:10,backgroundColor:'#fff',alignItems:'center',justifyContent:'center'},buttonText:{color:'#0b0e13',fontWeight:'900'},disabled:{opacity:.5},
 onlineText:{color:'#28d17c',textAlign:'center',fontWeight:'800'},offlineText:{color:'#e05252',textAlign:'center',fontWeight:'800'},
 card:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:14,padding:17,gap:17},info:{gap:5},infoLabel:{color:'#8f98a8',fontSize:11,fontWeight:'900'},infoValue:{color:'#fff',fontSize:15,fontWeight:'600'},pnlPositive:{color:'#28d17c',fontWeight:'900'},pnlNegative:{color:'#e05252',fontWeight:'900'},pnlZero:{color:'#f0a52b',fontWeight:'900'},
 refresh:{minHeight:48,borderRadius:10,borderWidth:1,borderColor:'#3b4350',alignItems:'center',justifyContent:'center'},refreshText:{color:'#fff',fontWeight:'900'},
 meta:{color:'#8f98a8',fontSize:11,fontWeight:'900'},time:{color:'#fff',fontWeight:'600',marginTop:-9},ap:{color:'#707988',fontSize:11},
  aiCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:14,padding:17,gap:12},providerCardHeader:{minHeight:44,flexDirection:'row',alignItems:'center',gap:8},providerCardModel:{color:'#f0b429',fontSize:11,fontWeight:'800',flex:1},providerCardArrow:{color:'#fff',fontSize:16,fontWeight:'900',width:24,textAlign:'center'},borradorIcon:{width:21,height:21},apiAddButton:{minHeight:34,borderWidth:1,borderColor:'#3b4350',borderRadius:8,backgroundColor:'#0f131a',paddingHorizontal:10,alignItems:'center',justifyContent:'center'},apiAddButtonText:{color:'#fff',fontSize:10,fontWeight:'900'},apiKeyRow:{gap:7,marginBottom:8},apiKeyNumber:{color:'#9da6b5',fontSize:10,fontWeight:'900'},apiRemoveButton:{width:34,height:34,alignItems:'center',justifyContent:'center'},apiRemoveText:{color:'#e05252',fontSize:18,fontWeight:'900'},apiManagerNote:{color:'#9da6b5',fontSize:10,lineHeight:15},providerApiSelectorRow:{flexDirection:'row',alignItems:'center',gap:7},providerApiRemove:{width:40,height:48,borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',alignItems:'center',justifyContent:'center'},providerApiRemoveText:{color:'#e05252',fontSize:20,fontWeight:'900'},providerSettingsModal:{width:'100%',height:'88%',backgroundColor:'#0b0e13',borderWidth:1,borderColor:'#3b4350',borderRadius:15,overflow:'hidden'},providerSettingsHeader:{minHeight:58,paddingHorizontal:16,flexDirection:'row',alignItems:'center',borderBottomWidth:1,borderBottomColor:'#2b323e'},providerSettingsTitle:{color:'#fff',fontSize:16,fontWeight:'900',flex:1},providerSettingsClose:{width:42,height:42,alignItems:'center',justifyContent:'center'},providerSettingsCloseText:{color:'#e05252',fontSize:26,fontWeight:'900'},providerSettingsScroll:{flex:1},providerSettingsContent:{padding:14,gap:12,paddingBottom:24},providerTestRow:{flexDirection:'row',alignItems:'center',gap:8,marginTop:2},providerTestButton:{minHeight:38,minWidth:100,borderWidth:1,borderColor:'#3b4350',borderRadius:8,backgroundColor:'#151a22',alignItems:'center',justifyContent:'center',paddingHorizontal:12},providerTestButtonText:{color:'#fff',fontSize:10,fontWeight:'900'},providerTestResult:{color:'#dce1e9',fontSize:10,lineHeight:15,backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',borderRadius:8,padding:9},extraProviderHeader:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},extraProviderRemove:{width:30,height:30,borderRadius:8,borderWidth:1,borderColor:'#5a3038',alignItems:'center',justifyContent:'center'},extraProviderRemoveText:{color:'#e05252',fontSize:24,fontWeight:'700',lineHeight:25},clearKeyButton:{width:32,height:42,alignItems:'center',justifyContent:'center'},clearKeyText:{color:'#e05252',fontSize:21,fontWeight:'900'},addProviderButton:{minHeight:58,borderRadius:12,borderWidth:1,borderColor:'#596273',borderStyle:'dashed',backgroundColor:'#151a22',flexDirection:'row',alignItems:'center',justifyContent:'center',gap:12},addProviderText:{color:'#fff',fontWeight:'900',fontSize:13},addProviderPlus:{color:'#28d17c',fontSize:27,fontWeight:'900'},providerChoice:{minHeight:48,borderRadius:9,borderWidth:1,borderColor:'#303744',backgroundColor:'#0f131a',paddingHorizontal:13,flexDirection:'row',alignItems:'center',justifyContent:'space-between'},aiTitle:{color:'#fff',fontSize:14,fontWeight:'900'},aiProvider:{color:'#f0b429',fontSize:12,fontWeight:'900'},aiLabel:{color:'#8f98a8',fontSize:11,fontWeight:'900'},aiTestButton:{minHeight:48,borderRadius:10,backgroundColor:'#222a38',borderWidth:1,borderColor:'#3b4350',alignItems:'center',justifyContent:'center'},aiTestButtonText:{color:'#fff',fontWeight:'900'},aiResult:{backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',borderRadius:10,padding:13,gap:7},aiResultLabel:{color:'#8f98a8',fontSize:10,fontWeight:'900'},aiResultText:{color:'#fff',fontSize:14,lineHeight:20,fontWeight:'600'},providerExtraHeaderRow:{minHeight:24,flexDirection:'row',alignItems:'center',justifyContent:'space-between',marginTop:-3},providerExtraTag:{color:'#28d17c',fontSize:8,fontWeight:'900',letterSpacing:.7},providerExtraRemove:{width:32,height:30,alignItems:'center',justifyContent:'center',borderWidth:1,borderColor:'#5a3136',borderRadius:7},providerExtraRemoveText:{color:'#e05252',fontSize:15,fontWeight:'900'},
 githubButton:{minHeight:54,borderRadius:12,borderWidth:1,borderColor:'#3b4350',paddingHorizontal:16,flexDirection:'row',alignItems:'center',gap:12},githubLogo:{width:24,height:24},githubText:{color:'#fff',fontWeight:'900',flex:1},githubVersion:{color:'#9da6b5',fontWeight:'800'},change:{color:'#dce1e9',fontSize:13,lineHeight:20},buildFilterRow:{flexDirection:'row',gap:8,marginTop:-7},buildFilterButton:{width:44,height:36,borderRadius:9,borderWidth:1,borderColor:'#3b4350',backgroundColor:'#151a22',alignItems:'center',justifyContent:'center',opacity:0.45},buildFilterCancelledOn:{borderColor:'#9da6b5',backgroundColor:'#303744',opacity:1},buildFilterFailedOn:{borderColor:'#e05252',backgroundColor:'#351a1e',opacity:1},buildFilterSuccessOn:{borderColor:'#28d17c',backgroundColor:'#10251b',opacity:1},buildFilterIcon:{fontSize:20,fontWeight:'900',lineHeight:22},buildFilterCancelledText:{color:'#9da6b5'},buildFilterFailedText:{color:'#e05252'},buildFilterSuccessText:{color:'#28d17c'},buildHistory:{width:'100%',gap:9},buildCard:{width:'100%',minWidth:0,flexDirection:'row',alignItems:'flex-start',gap:10,backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:12,padding:13},buildDescription:{flex:1,minWidth:0,flexShrink:1,color:'#dce1e9',fontSize:13,lineHeight:19},buildSuccess:{color:'#28d17c',fontSize:13,fontWeight:'900',minWidth:58},buildFailure:{color:'#e05252',fontSize:13,fontWeight:'900',minWidth:58},buildPending:{color:'#9da6b5',fontSize:13,fontWeight:'900',minWidth:58},
 saveIntervalButton:{minHeight:46,borderRadius:10,borderWidth:1,borderColor:'#3b4350',alignItems:'center',justifyContent:'center',backgroundColor:'#151a22'},saveIntervalText:{color:'#fff',fontWeight:'900',fontSize:12},
 intervalCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:14,padding:17,gap:12},intervalHeader:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},clockButton:{width:40,height:40,borderRadius:20,alignItems:'center',justifyContent:'center'},clockOn:{color:'#28d17c',fontSize:25,fontWeight:'900'},clockOff:{color:'#e05252',fontSize:22,fontWeight:'900'},intervalTitle:{color:'#fff',fontSize:14,fontWeight:'800'},select:{minHeight:44,borderWidth:1,borderColor:'#3b4350',borderRadius:9,paddingHorizontal:12,flexDirection:'row',alignItems:'center',justifyContent:'space-between',backgroundColor:'#0f131a'},selectText:{color:'#fff',fontWeight:'700'},selectArrow:{color:'#9da6b5',fontSize:12},menu:{borderWidth:1,borderColor:'#3b4350',borderRadius:9,backgroundColor:'#0f131a',overflow:'hidden'},menuItem:{paddingHorizontal:13,paddingVertical:12},menuText:{color:'#fff',fontWeight:'700'},sliderRow:{flexDirection:'row',alignItems:'center',gap:8},sliderMin:{color:'#9da6b5',fontSize:11,fontWeight:'800'},sliderMax:{color:'#9da6b5',fontSize:11,fontWeight:'800'},sliderTrack:{flex:1,height:32,borderRadius:16,backgroundColor:'transparent',position:'relative',justifyContent:'center'},sliderEnabled:{opacity:1},sliderDisabled:{opacity:0.4},sliderRail:{position:'absolute',left:9,right:9,top:13,height:6,borderRadius:3,backgroundColor:'#303744'},sliderFill:{position:'absolute',left:9,top:13,height:6,borderRadius:3,backgroundColor:'#fff'},sliderThumb:{position:'absolute',top:7,width:18,height:18,borderRadius:9,backgroundColor:'#fff',marginLeft:-9},intervalValue:{color:'#9da6b5',fontSize:11,fontWeight:'700'},
  modalBackdrop:{position:'absolute',top:0,left:0,right:0,bottom:0,zIndex:100,backgroundColor:'rgba(0,0,0,0.72)',alignItems:'center',justifyContent:'center',padding:22},modalCard:{width:'100%',backgroundColor:'#151a22',borderWidth:1,borderColor:'#3b4350',borderRadius:15,padding:18,gap:12},assistantLauncherCard:{width:'92%',minHeight:190,alignSelf:'center',justifyContent:'center'},providerPickerCard:{maxHeight:'90%'},providerPickerScroll:{width:'100%'},providerPickerContent:{gap:12,paddingBottom:2},modalTitle:{color:'#fff',fontSize:18,fontWeight:'900'},modalSub:{color:'#9da6b5',lineHeight:20},modalLabel:{color:'#8f98a8',fontSize:11,fontWeight:'900'},modalBig:{color:'#fff',fontSize:16,fontWeight:'900'},modalInput:{color:'#fff',backgroundColor:'#0f131a',borderWidth:1,borderColor:'#3b4350',borderRadius:9,padding:13,fontSize:16},modalButtons:{flexDirection:'row',gap:10,marginTop:5},modalCancel:{flex:1,minHeight:46,borderRadius:9,borderWidth:1,borderColor:'#3b4350',alignItems:'center',justifyContent:'center'},modalCancelText:{color:'#dce1e9',fontWeight:'900'},modalConfirm:{flex:1,minHeight:46,borderRadius:9,backgroundColor:'#fff',alignItems:'center',justifyContent:'center'},modalConfirmText:{color:'#0b0e13',fontWeight:'900'},editableRow:{gap:5},editableValue:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},pencil:{color:'#fff',fontSize:19,fontWeight:'900',paddingHorizontal:8},cardActionRow:{alignItems:'flex-end',marginTop:2},closeButton:{width:34,height:34,borderRadius:17,borderWidth:1,borderColor:'#3b4350',alignItems:'center',justifyContent:'center'},closeButtonText:{color:'#e05252',fontSize:16,fontWeight:'900'},
  selectedPairHeader:{flexDirection:'row',alignItems:'center',gap:8},selectedPairActions:{flexDirection:'row',alignItems:'center',gap:6},iconButton:{width:34,height:34,borderRadius:9,borderWidth:1,borderColor:'#303744',backgroundColor:'#151a22',alignItems:'center',justifyContent:'center'},favoriteIcon:{color:'#f0b429',fontSize:22,fontWeight:'900'},removePairIcon:{color:'#e05252',fontSize:25,fontWeight:'700',lineHeight:25},volumeSliderTrack:{height:34,borderRadius:17,backgroundColor:'transparent',position:'relative',justifyContent:'center'},volumeScale:{flexDirection:'row',justifyContent:'space-between'},
  orderTabs:{flexDirection:'row',backgroundColor:'#0f131a',borderRadius:12,borderWidth:1,borderColor:'#29303c',padding:4,marginBottom:10},orderTab:{flex:1,paddingVertical:11,alignItems:'center',borderRadius:9},orderTabSelected:{backgroundColor:'#222a38'},orderTabText:{color:'#8e97a8',fontWeight:'900',fontSize:12},orderTabTextSelected:{color:'#fff'},
quoteCard:{backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',borderRadius:11,padding:13,gap:10},quoteRow:{flexDirection:'row',gap:12},quoteSide:{flex:1,gap:4},bidText:{color:'#28d17c',fontSize:19,fontWeight:'900'},askText:{color:'#e05252',fontSize:19,fontWeight:'900'},instrumentOption:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},orderTitle:{color:'#fff',fontSize:17,fontWeight:'900'},orderInput:{color:'#fff',backgroundColor:'#0f131a',borderWidth:1,borderColor:'#3b4350',borderRadius:9,padding:13,minHeight:48,fontSize:16},directionRow:{flexDirection:'row',gap:10},directionButton:{flex:1,minHeight:46,borderWidth:1,borderColor:'#3b4350',borderRadius:9,alignItems:'center',justifyContent:'center',backgroundColor:'#0f131a'},buySelected:{borderColor:'#28d17c',backgroundColor:'#12271f'},sellSelected:{borderColor:'#e05252',backgroundColor:'#2b171a'},buyText:{color:'#28d17c',fontWeight:'900'},sellText:{color:'#e05252',fontWeight:'900'},marketButton:{minHeight:50,borderRadius:10,backgroundColor:'#16834e',alignItems:'center',justifyContent:'center'},marketButtonText:{color:'#fff',fontWeight:'900'},limitButton:{minHeight:50,borderRadius:10,backgroundColor:'#fff',alignItems:'center',justifyContent:'center'},limitButtonText:{color:'#0b0e13',fontWeight:'900'},historyModes:{flexDirection:'row',gap:10},historyMode:{flex:1,minHeight:48,borderWidth:1,borderColor:'#3b4350',borderRadius:10,alignItems:'center',justifyContent:'center',backgroundColor:'#151a22'},historyModeSelected:{backgroundColor:'#fff',borderColor:'#fff'},historyModeText:{color:'#dce1e9',fontWeight:'900'},historyModeTextSelected:{color:'#0b0e13'},historySection:{color:'#fff',fontSize:13,fontWeight:'900',marginTop:5},historySectionToggle:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',paddingVertical:4},sectionChevron:{color:'#fff',fontSize:25,fontWeight:'900',paddingHorizontal:8},historyCard:{backgroundColor:'#151a22',borderWidth:1,borderColor:'#2b323e',borderRadius:13,padding:15,gap:12},historyCardHeader:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:8},historyPair:{color:'#fff',fontSize:17,fontWeight:'900'},pairIdentity:{flex:1,minWidth:0,flexDirection:'row',alignItems:'center',gap:9},pairIcons:{flexDirection:'row',alignItems:'center',gap:5},pairIcon:{width:27,height:27,borderRadius:8,backgroundColor:'#0f131a',borderWidth:1,borderColor:'#303744',alignItems:'center',justifyContent:'center'},cryptoIcon:{backgroundColor:'#172033'},cryptoMark:{color:'#f4b942',fontSize:16,fontWeight:'900'},flagMark:{fontSize:17},pendingText:{color:'#f0b429',fontWeight:'900'},emptyHistory:{color:'#9da6b5',textAlign:'center',paddingVertical:18},menuEmpty:{color:'#9da6b5',padding:13}
});
