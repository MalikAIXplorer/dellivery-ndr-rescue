// Turns one customer message into structured signals: language, intents, day, slot, yes/no.
//
// This is deliberately plain keyword matching. It is fast, free, testable, and it runs on our
// own server, so names and addresses do not have to leave it. The LLM (llm.js) is only asked
// when these rules find nothing.
import { weekday, istNow, isoDate } from './dates.js';

// A trailing * means "starts with", which handles Hindi and Tamil word endings.
const WORDS = {
  optOut: ['unsubscribe*', 'opt out', 'optout', 'stop messag*', 'stop msg*', 'stop text*', 'stop send*', 'stop contact*', 'stop whatsapp*', 'stop calling', 'stop all', 'please stop', 'stop please', 'stop it', 'stop this', 'dont message', 'do not message', 'dont msg', 'dont text', 'do not text', 'dont contact', 'do not contact', 'never message', 'never contact', 'no more message*', 'remove my number', 'message mat', 'msg mat', 'message na kar*', 'message band', 'messages band', 'msg band', 'number hata*', 'band karo', 'band kar do', 'band kijiye', 'bhejna band*', 'बंद करो*', 'बंद कर दो*', 'बंद कीजिए*', 'stop karo', 'contact mat', 'मैसेज मत*', 'संदेश मत*', 'मेसेज मत*', 'मैसेज बंद*', 'संदेश बंद*', 'मैसेज भेजना बंद*', 'संपर्क मत*', 'स्टॉप', 'मुझे मैसेज न*', 'மெசேஜ் அனுப்பாதீ*', 'மெசேஜ் அனுப்ப வேண்டாம்', 'செய்தி அனுப்பாதீ*', 'செய்தி அனுப்ப வேண்டாம்', 'நிறுத்து*', 'ஸ்டாப்', 'message anuppa*', 'message pannathi*', 'message panna venda*'],
  abuse: ['idiot*', 'useless', 'stupid*', 'fool*', 'worst', 'hell', 'shut up', 'bastard*', 'fuck*', 'shit*', 'bloody', 'scam*', 'fraud*', 'nonsense', 'moron*', 'crap', 'bullshit', 'asshole*', 'bitch*', 'pathetic', 'get lost', 'wasting my time', 'pagal*', 'bekaar', 'bekar', 'bakwas*', 'bakwaas*', 'chutiy*', 'chutia*', 'madarch*', 'behench*', 'bhench*', 'bhosd*', 'gandu*', 'saala', 'saale', 'sala', 'sale kutte', 'kutte', 'kutta', 'kamine*', 'harami*', 'haraam*', 'dimag mat', 'dimaag mat', 'dimag kharab', 'nalayak*', 'chor ho', 'gadhe', 'gadha', 'पागल*', 'बेकार*', 'बकवास*', 'परेशान मत*', 'परेशान न*', 'दिमाग मत*', 'दिमाग खराब', 'चूतिय*', 'मादरचोद*', 'भेनचोद*', 'बहनचोद*', 'साले', 'साला', 'कुत्त*', 'कमीन*', 'हराम*', 'गधे*', 'नालायक*', 'चोर*', 'भाड़ में*', 'பயனற்ற*', 'தொல்லை*', 'முட்டாள்*', 'பைத்திய*', 'கேவல*', 'நாயே*', 'மோசமான*', 'திருட்டு*', 'muttal*', 'loosu', 'thevidiya*', 'otha', 'thollai'],
  discount: ['discount*', 'percent off', 'rupees off', 'rs off', 'coupon*', 'cashback*', 'cash back', 'refund*', 'compensat*', 'free delivery', 'free shipping', 'free gift', 'for free', 'money back', 'lower price', 'reduce the price', 'reduce price', 'price kam', 'kam karo', 'kam kar do', 'daam kam', 'rate kam', 'sasta', 'paisa wapas', 'paise wapas', 'paisa wapis', 'paise wapis', 'muft', 'छूट*', 'डिस्काउंट*', 'रिफंड*', 'रिफ़ंड*', 'मुफ्त*', 'मुफ़्त*', 'पैसे वापस', 'पैसा वापस', 'कूपन*', 'कैशबैक*', 'दाम कम*', 'कीमत कम*', 'தள்ளுபடி*', 'டிஸ்கவுண்ட்*', 'ரீஃபண்ட்*', 'ரீபண்ட்*', 'ரிஃபண்ட்*', 'இலவச*', 'பணத்தை திருப்பி*', 'பணம் திரும்ப*', 'விலை குறை*', 'thallupadi*'],
  prepaid: ['pay online', 'online pay*', 'online payment', 'paying online', 'online pe*', 'upi', 'gpay', 'google pay', 'phonepe', 'phone pe', 'paytm', 'prepaid', 'payment link', 'pay link', 'link bhej*', 'link send*', 'send link', 'send me link', 'send me a link', 'send the link', 'send me the link', 'pay by card', 'credit card', 'debit card', 'card se', 'pay now', 'net banking', 'netbanking', 'qr', 'pay digitally', 'ऑनलाइन*', 'यूपीआई*', 'पेमेंट लिंक*', 'लिंक भेज*', 'गूगल पे*', 'फोनपे*', 'पेटीएम*', 'कार्ड से*', 'प्रीपेड*', 'ஆன்லைன*', 'யுபிஐ*', 'யூபிஐ*', 'லிங்க்*', 'ஜிபே*', 'கூகுள் பே*', 'ப்ரீபெய்ட்*', 'online la'],
  notPrepaid: ['dont want to pay online', 'cannot pay online', 'cant pay online', 'not pay online', 'wont pay online', 'online nahi', 'online nahin', 'online payment nahi', 'online pay nahi', 'online mat', 'no online', 'ऑनलाइन नहीं*', 'ऑनलाइन पेमेंट नहीं*', 'ஆன்லைன் வேண்டாம்', 'ஆன்லைனில் வேண்டாம்', 'only cash', 'cash only', 'cash hi', 'cash se hi'],
  rto: ['never ordered', 'didnt order', 'did not order', 'not ordered', 'havent ordered', 'have not ordered', 'never placed', 'didnt place', 'did not place', 'not my order', 'not mine', 'dont want', 'do not want', 'dont wnt', 'no longer want', 'no longer need', 'not interested', 'cancel*', 'return it', 'return the*', 'return this', 'return my*', 'return kar*', 'please return', 'just return', 'send it back', 'send back', 'take it back', 'take back', 'dont need', 'do not need', 'no use for', 'get rid of', 'no need for it', 'no need for this', 'no need of', 'not take it', 'wont take*', 'not accept*', 'wont accept*', 'dont send it', 'do not send it', 'dont deliver', 'do not deliver', 'mat bhej*', 'मत भेज*', 'zaroorat nahi', 'zarurat nahi', 'jarurat nahi', 'ज़रूरत नहीं*', 'जरूरत नहीं*', 'தேவைப்படாது*', 'take it away', 'keep it yourself', 'not needed', 'not required', 'refuse', 'refused it', 'reject*', 'already bought', 'changed my mind', 'order nahi kiya', 'order nahin kiya', 'order nhi kiya', 'order hi nahi kiya', 'order hi nahin kiya', 'order hi nhi kiya', 'kiya hi nahi', 'nahi kiya order', 'mera order nahi', 'nahi mang*', 'nahin mang*', 'nhi mang*', 'nahi chahiye', 'nahin chahiye', 'nhi chahiye', 'nai chahiye', 'nahi chaiye', 'nahi chahie', 'nahi chaheye', 'chahiye hi nahi', 'chahiye nahi', 'nahi lena', 'nahin lena', 'nhi lena', 'nahi lunga', 'nahi lungi', 'wapas*', 'wapis*', 'vapas*', 'vapis*', 'mana kar*', 'radd*', 'ऑर्डर नहीं*', 'आर्डर नहीं*', 'ऑर्डर नही*', 'ऑर्डर ही नहीं*', 'ऑर्डर मेरा नहीं*', 'मेरा नहीं*', 'नहीं चाहिए*', 'नही चाहिए*', 'नहीं चाहिये*', 'नहीं मंग*', 'नहीं मँग*', 'नहीं लेना*', 'नहीं लूँग*', 'नहीं लूंग*', 'वापस*', 'वापिस*', 'रद्द*', 'कैंसल*', 'कैंसिल*', 'ஆர்டர் செய்யவில்லை*', 'ஆர்டர் செய்யல*', 'ஆர்டர் பண்ணல*', 'ஆர்டரே செய்ய*', 'வேண்டாம்*', 'வேணாம்*', 'தேவையில்லை*', 'தேவை இல்லை*', 'ரத்து*', 'கேன்சல்*', 'திருப்பி*', 'திரும்ப எடு*', 'திரும்ப அனுப்*', 'vendam*', 'venda', 'venam', 'order pannala*', 'order pannave*', 'thiruppi*'],
  notRto: ['wapas aao', 'wapas aana', 'wapas aa jao', 'वापस आओ*', 'वापस आइए*', 'dont cancel', 'do not cancel', 'not cancel', 'didnt cancel', 'did not cancel', 'never cancel*', 'dont return', 'do not return', 'didnt refuse', 'did not refuse', 'never refused', 'didnt reject', 'cancel mat*', 'cancel nahi*', 'cancel na*', 'wapas mat*', 'wapas nahi*', 'return mat*', 'return nahi*', 'mana nahi*', 'रद्द मत*', 'रद्द न*', 'कैंसल मत*', 'कैंसिल मत*', 'कैंसल न*', 'वापस मत*', 'वापस न*', 'मना नहीं*', 'ரத்து செய்யாதீ*', 'ரத்து செய்ய வேண்டாம்*', 'கேன்சல் செய்யாதீ*', 'கேன்சல் பண்ணாதீ*', 'கேன்சல் வேண்டாம்*', 'திருப்பி அனுப்பாதீ*', 'cancel panna venda*', 'cancel pannathi*', 'mistakenly cancel*'],
  want: ['want it', 'want this', 'i want', 'need it', 'deliver*', 'redeliver*', 'send it', 'reschedule*', 'come again', 'try again', 'once more', 'one more time', 'another attempt', 'attempt again', 'retry', 'come back', 'bring it', 'dobara', 'phir se', 'firse', 'wapas aao', 'दोबारा*', 'दुबारा*', 'फिर से*', 'மீண்டும்*', 'மறுபடி*', 'thirumba vaanga',  'chahiye', 'chaiye', 'bhej do', 'bhej dijiye', 'bhejo', 'bhej dena', 'aa jao', 'aa jana', 'le lunga', 'le lungi', 'चाहिए*', 'चाहिये*', 'भेज*', 'आ जाइए*', 'आ जाओ*', 'वेण्डुम्', 'வேண்டும்*', 'வேணும்*', 'அனுப்ப*', 'வாருங்க*', 'வாங்க', 'venum', 'vendum', 'anuppu*', 'vaanga'],
  human: ['human', 'real person', 'talk to someone', 'speak to someone', 'talk to a person', 'talk to person', 'customer care', 'customer support', 'customer service', 'call me', 'agent', 'executive', 'manager', 'supervisor', 'representative', 'insaan*', 'kisi se baat', 'baat karni', 'baat karna', 'baat karao', 'call karo', 'call kar do', 'call kijiye', 'किसी से बात*', 'बात करनी*', 'बात करना*', 'बात कराइ*', 'कॉल कर*', 'फोन कर*', 'फ़ोन कर*', 'कस्टमर केयर*', 'मैनेजर*', 'மனித*', 'பேச வேண்டும்*', 'பேசணும்*', 'கஸ்டமர் கேர்*', 'அழையுங்கள்*', 'கால் பண்ணு*', 'மேலாளர்*', 'pesanum'],
  received: ['already received', 'already delivered', 'already got', 'i got it', 'i received', 'have received', 'mil gaya', 'mil gya', 'mil chuka', 'मिल गया*', 'मिल चुका*', 'கிடைத்துவிட்டது*', 'கிடைச்சிடுச்சு*', 'வந்துவிட்டது*', 'kidaichiduchu'],
  noCash: ['no cash', 'not have cash', 'dont have cash', 'didnt have cash', 'did not have cash', 'without cash', 'cash nahi', 'cash nahin', 'cash nhi', 'nakad nahi', 'paise nahi', 'paisa nahi', 'नकद नहीं*', 'कैश नहीं*', 'पैसे नहीं*', 'பணம் இல்ல*', 'கேஷ் இல்ல*', 'panam illa*', 'cash illa*'],
  askWho: ['who are you', 'who is this', 'whos this', 'are you a bot', 'are you bot', 'are you human', 'kaun ho', 'kon ho', 'kaun hai', 'aap kaun', 'bot ho', 'कौन हो*', 'कौन हैं*', 'कौन बोल*', 'यह कौन*', 'நீங்கள் யார்*', 'யார் நீங்க*', 'neenga yaaru'],
  askOrder: ['which order', 'what order', 'which product', 'what product', 'which item', 'what item', 'what is it', 'what is this', 'how much', 'what is the amount', 'amount kitna', 'kitna paisa', 'kitne paise', 'kitna dena', 'kitne ka', 'kaunsa order', 'konsa order', 'kaun sa order', 'kya order', 'order details', 'कौन सा ऑर्डर*', 'कौनसा ऑर्डर*', 'कितना पैसा*', 'कितने पैसे*', 'कितने का*', 'क्या ऑर्डर*', 'எந்த ஆர்டர்*', 'என்ன ஆர்டர்*', 'எவ்வளவு*', 'enna order', 'evlo'],
  askWhen: ['when will', 'when is it', 'when can', 'where is my', 'kab aayega', 'kab ayega', 'kab milega', 'kab tak', 'kahan hai', 'kaha hai', 'कब आएगा*', 'कब मिलेगा*', 'कब तक*', 'कहाँ है*', 'कहां है*', 'எப்போது வரும்*', 'எப்ப வரும்*', 'எங்கே*', 'eppo varum'],
  otherFamily: ['my brother ordered', 'my wife ordered', 'my husband ordered', 'my son ordered', 'my daughter ordered', 'my sister ordered', 'my mother ordered', 'my father ordered', 'bhai ne', 'behen ne', 'biwi ne', 'pati ne', 'bete ne', 'beti ne', 'papa ne', 'mummy ne', 'भाई ने*', 'बहन ने*', 'पत्नी ने*', 'पति ने*', 'बेटे ने*', 'बेटी ने*'],
  addressWrong: ['address is wrong', 'wrong address', 'address wrong', 'address galat', 'galat address', 'address change', 'change address', 'change the address', 'change my address', 'new address', 'naya address', 'address badal*', 'address update', 'update address', 'update my address', 'incorrect address', 'different address', 'another address', 'dusre address', 'doosre address', 'shifted', 'moved to', 'pincode is wrong', 'wrong pincode', 'pincode galat', 'पता गलत*', 'पता ग़लत*', 'गलत पता*', 'पता बदल*', 'नया पता*', 'எட்ரஸ் தப்பு*', 'முகவரி தவறு*', 'முகவரி மாற்ற*', 'தவறான முகவரி*', 'புதிய முகவரி*', 'அட்ரஸ் தப்பு*', 'அட்ரஸ் மாற்ற*', 'address thappu', 'address maathu*'],
  addressRight: ['address is correct', 'address is right', 'address is fine', 'address is ok', 'address correct', 'same address', 'address sahi', 'address theek', 'address thik', 'address same', 'wahi address', 'पता सही*', 'पता ठीक*', 'वही पता*', 'முகவரி சரி*', 'அதே முகவரி*', 'அட்ரஸ் சரி*', 'address correct dhan'],
  yes: ['no change*', 'no need to change', 'nothing to change', 'yes', 'yeah', 'yep', 'yup', 'yess', 'ya', 'y', 'ok', 'okay', 'okey', 'k', 'sure', 'correct', 'right', 'confirm', 'confirmed', 'perfect', 'fine', 'good', 'great', 'go ahead', 'proceed', 'haan', 'han', 'haa', 'ha', 'hn', 'hanji', 'haanji', 'ji', 'sahi', 'theek', 'thik', 'thek', 'bilkul', 'kar do', 'kardo', 'chalega', 'हाँ', 'हां', 'हा', 'जी', 'सही', 'ठीक', 'बिल्कुल', 'बिलकुल', 'कर दो', 'कर दीजिए', 'ஆம்', 'ஆமா*', 'ஆமாம்', 'சரி*', 'ஓகே', 'ஓக்கே', 'aam', 'aama', 'aamaa', 'amaam', 'sari', 'seri', 'sarithan', '👍', '✅', '👌'],
  no: ['no', 'nope', 'nah', 'not correct', 'not right', 'wrong', 'incorrect', 'nahi', 'nahin', 'nhi', 'nai', 'galat', 'नहीं', 'नही', 'ना', 'गलत', 'ग़लत', 'இல்லை', 'இல்ல', 'தவறு*', 'தப்பு*', 'illa', 'illai', 'thappu', '👎', 'wait'],
  notNo: ['no change*', 'no one was', 'nobody was', 'no need to change', 'nothing to change', 'kuch nahi badalna', 'no problem', 'no issue', 'no issues', 'no worries', 'koi baat nahi', 'koi baat nahin', 'koi dikkat nahi', 'कोई बात नहीं', 'कोई दिक्कत नहीं', 'பரவாயில்லை'],
  thanks: ['thanks', 'thank you', 'thank u', 'thx', 'dhanyavad*', 'dhanyawad*', 'shukriya', 'धन्यवाद*', 'शुक्रिया*', 'நன்றி*', 'nandri', '🙏'],
  hello: ['hi', 'hello', 'hey', 'namaste', 'नमस्ते', 'வணக்கம்', 'vanakkam'],
  noLandmark: ['no landmark', 'landmark nahi', 'koi landmark nahi', 'landmark nahin', 'without landmark', 'dont have a landmark', 'लैंडमार्क नहीं*', 'கோई लैंडमार्क', 'லேண்ட்மார்க் இல்ல*'],
};

const DAYS = [
  // Longest phrases first: matched text is removed so "tomorrow" does not match inside "day after tomorrow".
  { offset: 2, words: ['day after tomorrow', 'day after tmrw', 'day after tmr', 'day after tom', 'parso*', 'parson', 'परसो*', 'நாளை மறுநாள்*', 'நாளை மறு நாள்*', 'நாளைக்கு மறுநாள்*', 'நாளைமறுநாள்*', 'நாளை மறுதினம்*', 'மறுநாள்*', 'naalai marunaal*', 'nalai marunal*', 'naalaikku marunaal*'] },
  { offset: 1, words: ['tomorrow', 'tommorow', 'tommorrow', 'tomorow', 'tmrw', 'tmr', 'tomo', 'kal', 'कल', 'நாளை*', 'naalai*', 'nalai*', 'naalaiku', 'nalaiku'] },
  { offset: 0, words: ['today', 'tonight', 'right away', 'immediately', 'asap', 'as soon as possible', 'abhi chahiye', 'aaj', 'aj', 'right now', 'abhi bhej*', 'आज', 'இன்று*', 'இன்னைக்கு*', 'இன்றைக்கு*', 'indru', 'innaiku', 'innaikku', 'inniku'] },
];
const WEEKDAYS = [
  ['sunday', 'sun', 'itwar', 'itvaar', 'ravivar', 'रविवार*', 'इतवार*', 'ஞாயிறு*', 'ஞாயிற்று*', 'nyayiru'],
  ['monday', 'mon', 'somvar', 'somvaar', 'सोमवार*', 'திங்கள்*', 'திங்கட்*', 'thingal'],
  ['tuesday', 'tue', 'tues', 'mangalvar', 'mangalwar', 'mangal', 'मंगलवार*', 'मंगल', 'செவ்வாய்*', 'sevvai'],
  ['wednesday', 'wed', 'budhvar', 'budhwar', 'बुधवार*', 'புதன்*', 'budhan'],
  ['thursday', 'thu', 'thurs', 'guruvar', 'guruwar', 'गुरुवार*', 'गुरूवार*', 'बृहस्पतिवार*', 'வியாழ*', 'viyazhan'],
  ['friday', 'fri', 'shukravar', 'shukrawar', 'शुक्रवार*', 'வெள்ளி*', 'velli'],
  ['saturday', 'sat', 'shanivar', 'shaniwar', 'शनिवार*', 'சனி*', 'sani'],
];
const FAR = ['next week', 'next month', 'after a week', 'one week', 'a week', 'agle hafte', 'agle week', 'agle mahine', 'ek hafte', 'ek hafta', 'अगले हफ्ते*', 'अगले हफ़्ते*', 'अगले सप्ताह*', 'अगले महीने*', 'एक हफ्ते*', 'அடுத்த வார*', 'அடுத்த மாத*', 'ஒரு வார*', 'adutha vaaram'];
const SLOT_WORDS = {
  morning: ['morning', 'mornin', 'forenoon', 'subah', 'subha', 'savere', 'सुबह*', 'सवेरे*', 'காலை*', 'காலையில்', 'kaalai*', 'kalaila'],
  afternoon: ['afternoon', 'noon', 'lunch*', 'dopahar', 'dopeher', 'dopehar', 'dupahar', 'दोपहर*', 'மதிய*', 'பிற்பகல்*', 'மத்தியான*', 'madhiyam', 'mathiyam', 'mathiyanam'],
  evening: ['evening', 'evng', 'tonight', 'night', 'shaam', 'sham', 'shyam ko', 'raat', 'after office', 'after work', 'शाम*', 'रात*', 'மாலை*', 'இரவு*', 'சாயந்தர*', 'சாயங்கால*', 'maalai*', 'malaila', 'saayangalam', 'sayangalam'],
};
const ANYTIME = ['anytime', 'any time', 'whenever', 'kabhi bhi', 'kisi bhi time', 'कभी भी*', 'किसी भी समय*', 'எப்போது வேண்டுமானாலும்*', 'எப்ப வேணாலும்*', 'eppo venalum'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, இரண்டு: 2, மூன்று: 3, நான்கு: 4, ஐந்து: 5 };
const NEGATIONS = 'nahi|nahin|nhi|nai|mat|not|cant|नहीं|नही|मत|வேண்டாம்|வேணாம்|இல்லை|முடியாது|vendam|venda|mudiyathu';
const PAST = ['was', 'were', 'wasnt', 'yesterday', 'tha', 'thi', 'came', 'aaya', 'aya', 'था', 'थी', 'थे', 'आया', 'இருந்தேன்*', 'வந்தார்*', 'வரவில்லை*', 'இல்லாமல்*'];
const UNAVAILABLE = ['not at home', 'not home', 'not available', 'unavailable', 'not in town', 'wont be*', 'will not be*', 'out of town', 'out of station', 'travelling', 'busy', 'not free', 'nahi rahunga', 'nahi rahungi', 'nahi hoon', 'nahi hu', 'nahi honge', 'koi nahi hoga', 'koi nahi rahega', 'कोई नहीं होगा*', 'nobody will be', 'no one will be', 'नहीं रहूँग*', 'नहीं रहूंग*', 'नहीं हूँ', 'नहीं हूं', 'बाहर हूँ', 'बाहर हूं', 'வீட்டில் இல்லை*', 'வீட்ல இல்ல*', 'இருக்க மாட்டேன்*', 'ஊரில் இல்லை*'];
const FUTURE = ['deliver', 'come', 'send', 'please', 'bhej*', 'aa jao', 'aana', 'aa jana', 'theek', 'chahiye', 'भेज*', 'आ जा*', 'ठीक', 'चाहिए*', 'அனுப்பு*', 'வாருங்க*', 'வாங்க*'];

const HINGLISH = /(^| )(hai|hain|haan|nahi|nahin|nhi|kya|kal|parso|aaj|subah|shaam|dopahar|bhej|bhejo|karo|kar|mera|mujhe|mai|aap|tum|ghar|chahiye|ka|ki|ke|ko|se|pe|mein|toh|bhai|bhaiya|dijiye|kijiye|galat|sahi|theek|thik|paise|wapas|kyun|kab|kaun|tha|thi|raha|rahi|karna|lunga|lungi|abhi|baad|nai|jao|gaya|ji|batao|bolo|accha|acha|karo|chahte|hoon|hu|hun|phir|maine|bhejna|liye|wala|kitna)(?= |$)/g;
const TANGLISH = /(^| )(venum|vendum|vendam|venda|naalai|nalai|nalaiku|naalaiku|naalaikku|illa|illai|aama|aamaa|anuppu|anuppunga|pannala|pannunga|panna|enna|eppo|evlo|vaanga|kaalai|kaalaila|maalai|maalaila|madhiyam|seri|sari|nandri|vanakkam|neenga|naan|la)(?= |$)/g;

/** Lower-cases, unifies digits and spelling variants, and pads with spaces for whole-word matching. */
export function normalise(text) {
  const s = String(text).normalize('NFC').toLowerCase()
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[०-९]/g, (d) => d.charCodeAt(0) - 0x966).replace(/[௦-௯]/g, (d) => d.charCodeAt(0) - 0xbe6)
    .replace(/\u093c/g, '').replace(/[\u0958-\u095f]/g, (c) => c.normalize('NFD')[0])
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}]+/gu, ' ').trim();
  return ` ${s} `;
}

const cache = new Map();
function patternFor(list) {
  if (!cache.has(list)) {
    const alternatives = [...list].map((w) => {
      const prefix = w.endsWith('*');
      const word = normalise(prefix ? w.slice(0, -1) : w).trim();
      return prefix ? `${word}[^ ]*` : `${word}(?= )`;
    }).sort((a, b) => b.length - a.length);
    cache.set(list, new RegExp(` (?:${alternatives.join('|')})`, 'gu'));
  }
  const re = cache.get(list);
  re.lastIndex = 0;
  return re;
}
const has = (norm, list) => patternFor(list).test(norm);
const strip = (norm, list) => norm.replace(patternFor(list), ' ');

export function detectLanguage(text, current = 'en') {
  const count = (re) => (text.match(re) ?? []).length;
  const tamil = count(/[\u0b80-\u0bff]/g);
  const hindi = count(/[\u0900-\u097f]/g);
  if (tamil || hindi) return tamil >= hindi ? 'ta' : 'hi';
  const norm = normalise(text);
  const tanglish = (norm.match(TANGLISH) ?? []).length;
  const hinglish = (norm.match(HINGLISH) ?? []).length;
  if (tanglish && tanglish >= hinglish) return 'ta';
  if (hinglish) return 'hinglish';
  // One-word replies such as "ok", "STOP" or a pincode say nothing about language.
  const words = norm.match(/[a-z]{2,}/g) ?? [];
  return words.length >= 2 ? 'en' : current;
}

/** Drops "not tomorrow" / "kal nahi" style negated day and slot words. */
function dropNegated(norm, words) {
  const source = patternFor(words).source;
  return norm
    .replace(new RegExp(` (?:not|cant|not on|not in the|dont want it|dont need it|dont come|dont want it on)(?=${source})${source}`, 'gu'), ' ')
    .replace(new RegExp(`${source}(?: (?:ko|mein|ke liye|को|में|is|works|will|ஆனால்))? (?:${NEGATIONS})(?= )`, 'gu'), ' ');
}

function parseDays(clauses, now) {
  const found = [];
  let far = false;
  for (const clause of clauses) {
    if (has(clause, PAST) && !has(clause, FUTURE)) continue;
    let rest = clause;
    const take = (words, offset) => {
      rest = dropNegated(rest, words);
      for (const m of rest.matchAll(patternFor(words))) found.push({ offset, at: found.length ? 1000 * found.length + m.index : m.index });
      rest = strip(rest, words);
    };
    if (has(rest, FAR)) { far = true; rest = strip(rest, FAR); }

    const inDays = rest.match(/ (\d{1,2}|[^ ]+) (?:days?|din|dino|दिन|दिनों|நாட்கள*|நாள்)(?: [^ ]+)? ?(?:later|after|baad|mein|time|बाद|में|கழித்து|பிறகு)?/u);
    const n = inDays && (Number(inDays[1]) || NUMBER_WORDS[inDays[1]]);
    if (n) { found.push({ offset: n, at: found.length }); rest = rest.replace(inDays[0], ' '); }

    const today = istNow(now);
    const dated = rest.match(/ (\d{1,2})(?:st|nd|rd|th)? (?:of )?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/)
      ?? rest.match(/ (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?= )/);
    const dayOnly = rest.match(/ (\d{1,2})(?:st|nd|rd|th|(?: (?:tarikh|tareekh|तारीख|தேதி)))(?= )/);
    if (dated || dayOnly) {
      const day = Number(dated ? (Number(dated[1]) || dated[2]) : dayOnly[1]);
      const month = dated ? MONTHS.indexOf(dated[1].match(/[a-z]/) ? dated[1] : dated[2]) : today.getUTCMonth();
      let target = Date.UTC(today.getUTCFullYear(), month, day);
      const midnight = Date.parse(`${isoDate(0, now)}T00:00:00Z`);
      if (target < midnight) target = dated ? Date.UTC(today.getUTCFullYear() + 1, month, day) : Date.UTC(today.getUTCFullYear(), month + 1, day);
      found.push({ offset: Math.round((target - midnight) / 86_400_000), at: found.length });
    }

    for (const { offset, words } of DAYS) take(words, offset);
    WEEKDAYS.forEach((words, day) => take(words, ((day - weekday(0, now) + 7) % 7) || 7));
  }
  if (!found.length) return far ? 99 : null;
  // "tomorrow or the day after" takes the earliest option.
  return Math.min(...found.map((f) => f.offset));
}

function parseSlot(norm) {
  if (has(norm, ANYTIME)) return 'any';
  const found = [];
  for (const [slot, words] of Object.entries(SLOT_WORDS)) {
    const rest = dropNegated(norm, words);
    const m = patternFor(words).exec(rest);
    if (m) found.push({ slot, index: norm.indexOf(m[0].trim()) });
  }
  if (found.length) return found.sort((a, b) => a.index - b.index)[0].slot;

  const clock = norm.match(/ (\d{1,2})(?: ([0-5]\d))? ?(am|pm|baje|bje|o ?clock|बजे|மணி[^ ]*|mani)(?= )/u)
    ?? norm.match(/ (?:after|before|by|around|between|at) (\d{1,2})(?: ([0-5]\d))?(?= )(?! (?:days|din))/);
  if (!clock) return null;
  let hour = Number(clock[1]);
  if (hour > 23) return null;
  if (clock[3] === 'pm' && hour < 12) hour += 12;
  else if (clock[3] !== 'am' && hour >= 1 && hour <= 7) hour += 12; // "5 baje" means 5 pm for a delivery
  return hour < 12 ? 'morning' : hour < 16 ? 'afternoon' : 'evening';
}

/** Main entry point. All fields are signals; agent.js decides what to do with them. */
export function understand(text, { language = 'en', now } = {}) {
  // Clauses are joined with "|" so that a phrase cannot match across a comma or full stop:
  // "nahi nahi, chahiye" (no no, I want it) must never read as "nahi chahiye" (I don't want it).
  const written = String(text).replace(/(?<![\d/])(\d{1,2})[/-](0?[1-9]|1[0-2])(?:[/-]\d{2,4})?(?![\d/])/g, (m, d, mon) => (d <= 31 ? `${d} ${MONTHS[mon - 1]}` : m)); // 29/12 -> 29 dec
  const clauses = written.split(/[.,;!?\n।]+(?=\s|$)|\b(?:but|lekin|par)\b|लेकिन|ஆனால்/iu).map(normalise).filter((c) => c.trim());
  const norm = ` ${clauses.map((c) => c.trim()).join(' | ')} `;

  // "I am not at home tomorrow. Come on Tuesday": ignore times the customer rules out.
  const usable = clauses.filter((c) => !has(c, UNAVAILABLE) || has(c, FUTURE));
  const day = parseDays(usable, now);
  const slot = parseSlot(` ${usable.map((c) => c.trim()).join(' | ')} `);
  const discount = has(norm, WORDS.discount) || /\d+ ?(?:%|percent) ?(?:off|discount)/i.test(text);
  const notPrepaid = has(norm, WORDS.notPrepaid);
  // "paise wapas" is a refund request, "cancel mat karo" means keep the order.
  const rtoText = strip(strip(strip(norm, WORDS.discount), WORDS.notRto), WORDS.notPrepaid);
  const notRto = has(norm, WORDS.notRto);
  const no = has(strip(norm, WORDS.notNo), WORDS.no);

  const signals = {
    language: detectLanguage(text, language),
    day,
    slot,
    optOut: /^ (?:stop ?)+$/.test(norm) || has(norm, WORDS.optOut),
    abuse: has(norm, WORDS.abuse),
    discount,
    prepaid: (has(norm, WORDS.prepaid) || /^ (?:yes |ok |haan )?online(?: please| pls| kar do| karo| chalega)? $/.test(norm)) && !notPrepaid,
    rto: has(rtoText, WORDS.rto),
    want: notRto || (day === null && usable.length < clauses.length) || has(strip(norm, WORDS.rto), WORDS.want),
    yes: has(norm, WORDS.yes) && !no,
    no,
  };
  for (const key of ['human', 'received', 'noCash', 'askWho', 'askOrder', 'askWhen', 'otherFamily', 'addressWrong', 'addressRight', 'thanks', 'hello', 'noLandmark']) {
    signals[key] = has(norm, WORDS[key]);
  }
  // A concrete day beats "don't want it": "don't want it today, come Tuesday".
  if (signals.rto && day !== null && (signals.want || signals.otherFamily || slot)) signals.rto = false;
  if (signals.rto && signals.prepaid) signals.rto = false;
  return signals;
}

/** True when the rules found nothing to act on, so asking the LLM is worthwhile. */
export function isUnclear(s) {
  return !(s.day !== null || s.slot || s.optOut || s.abuse || s.discount || s.prepaid || s.rto || s.want || s.yes || s.no || s.human
    || s.received || s.noCash || s.askWho || s.askOrder || s.askWhen || s.addressWrong || s.addressRight || s.thanks || s.hello || s.noLandmark);
}
