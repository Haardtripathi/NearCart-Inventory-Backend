"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SEARCH_SIGNS = void 0;
exports.normalizeSearch = normalizeSearch;
exports.parseSearch = parseSearch;
exports.searchRelevance = searchRelevance;
exports.correctSearch = correctSearch;
/**
 * What shoppers type, and what the shop calls it. Each line is one thing: catalog words first, then
 * how people say or spell it in English, Hindi and Gujarati. Typing any of them finds all of them.
 *
 * Brands stand behind the "+": whoever types "dettol" sees Dettol first and Savlon after it, but
 * "aloo" lists potatoes before Aloo Bhujia. A "?" marks a word that is understood but not looked
 * for in other products' names, because it also means something else there: "patti" is a bandage,
 * and tea leaves on a tea packet. Only add words that mean the same thing to a shopper: "aloo" and "potato" yes, "chips" and
 * "potato" no. A word may stand on two lines ("mari" is Marie biscuits and black pepper).
 */
const SAME_THING = `
milk|doodh|dudh|dud|दूध|દૂધ
curd|dahi|yogurt|yoghurt|dahin|दही|દહીં
buttermilk|chaas|chhas|chhaas|chach|chaach|छाछ|છાશ
butter|makhan|makkhan|maakhan|मक्खन|માખણ
ghee|ghi|desi ghee|घी|ઘી
paneer|panir|cottage cheese|पनीर|પનીર
cheese|chij|cheez|चीज़|ચીઝ
cream|malai|मलाई|મલાઈ
milk powder|doodh powder|dairy whitener|milkmaid
shrikhand|srikhand|श्रीखंड|શ્રીખંડ
bread|bred|double roti|ब्रेड|બ્રેડ
pav|pao|paav|ladi pav|पाव|પાંઉ
bun|buns|burger bun
rusk|toast|khari toast|टोस्ट|ટોસ્ટ
cake|kek|pastry|केक|કેક
egg|eggs|anda|ande|inda|अंडा|अंडे|ઈંડા
atta|aata|ata|wheat flour|gehu ka atta|gehun ka atta|gehu|gehun|ghau no lot|ghau|आटा|ઘઉંનો લોટ
maida|refined flour|all purpose flour|maido|मैदा|મેંદો
besan|gram flour|chana no lot|chana flour|बेसन|ચણાનો લોટ
sooji|suji|rava|ravo|semolina|सूजी|રવો
poha|pauva|pawa|pauwa|flattened rice|पोहा|પૌંઆ
rice|chawal|chaval|chokha|चावल|ચોખા
basmati|basmati rice|basmati chawal
dal|daal|pulses|lentil|lentils|दाल|દાળ
toor dal|tur dal|tuver dal|tuvar dal|tuver|tuvar|arhar|arhar dal|तुअर दाल|તુવેર દાળ
moong|mung|mag?|moong dal|mung dal|green gram|मूंग|મગ
chana|chickpea|chickpeas|chole|chhole|kabuli chana|चना|ચણા
chana dal|bengal gram|चना दाल|ચણા દાળ
urad|urad dal|adad|adad dal|उड़द|અડદ
rajma|kidney beans|kidney bean|राजमा|રાજમા
masoor|masur|masoor dal|red lentil|मसूर|મસૂર
sugar|chini|cheeni|khand|shakkar|suger|चीनी|ખાંડ
jaggery|gur|gud|gol?|गुड़|ગોળ
salt|namak|mithu|meethu|नमक|મીઠું
oil|tel|cooking oil|edible oil|तेल|તેલ
groundnut oil|peanut oil|singtel|sing tel|mungfali tel|मूंगफली तेल|સીંગતેલ
sunflower oil|sunflower tel|surajmukhi tel|surajmukhi|सूरजमुखी तेल|સૂરજમુખી તેલ
cottonseed oil|kapasiya tel|kapasia tel|કપાસિયા તેલ
mustard oil|sarson tel|sarson ka tel|sarso tel|rai nu tel|सरसों का तेल|રાઈનું તેલ
hair oil|baal ka tel|coconut hair oil|nariyal tel|kopra tel|kopru tel
turmeric|haldi|haldar|हल्दी|હળદર
chilli powder|chili powder|mirch powder|lal mirch|marchu|red chilli powder|लाल मिर्च|મરચું
coriander powder|dhana powder|dhaniya powder|धनिया पाउडर|ધાણા પાવડર
cumin|jeera|jiru|zeera|जीरा|જીરું
mustard seeds|mustard seed|rai?|राई|રાઈ
asafoetida|hing|हींग|હિંગ
black pepper|pepper|kali mirch|mari?|काली मिर्च|મરી
cardamom|elaichi|elchi|इलायची|એલચી
clove|cloves|laung|lavang|लौंग|લવિંગ
cinnamon|dalchini|taj?|दालचीनी|તજ
masala|spice|spices|masalo|मसाला|મસાલો
tea|chai|chaa|cha?|chai patti|chaipatti|chay|चाय|ચા
coffee|kofi|cofee|coffe|कॉफी|કોફી
biscuit|biscuits|biskit|biscut|biskut|cookie|cookies|बिस्कुट|બિસ્કિટ
marie|mari|marie biscuit
parle g|parleg|parle ji|पारले जी|પારલે જી
good day|goodday|gudday
noodle|noodles|नूडल्स|નૂડલ્સ + maggi|maggie|megi|meggi
chips|wafer|wafers|vefar|veffer|crisps|चिप्स|વેફર
namkeen|namkin|farsan|namkeens|नमकीन|ફરસાણ
sev|gathiya|ganthiya|सेव|સેવ
bhujia|bhujiya|भुजिया|ભુજિયા
papad|papadum|पापड़|પાપડ
khakhra|khakra|खाखरा|ખાખરા
pickle|achar|achaar|athanu|अचार|અથાણું
ketchup|tomato sauce|tomato ketchup|सॉस|સોસ
jam|jem|जैम|જામ
honey|shahad|shehad|madh?|शहद|મધ
chocolate|choclate|chocolates|choklet|चॉकलेट|ચોકલેટ
toffee|candy|goli?|pipar?|toffees|टॉफी|પીપર
sweets|mithai|mithaai|मिठाई|મીઠાઈ
ice cream|icecream|ice-cream|आइसक्रीम|આઈસ્ક્રીમ
soft drink|soft drinks|cold drink|cold drinks|cola|soda|thanda|कोल्ड ड्रिंक|ઠંડુ પીણું + coke|coca cola|thums up|thumbs up|pepsi|sprite
juice|ras?|fruit juice|जूस|જ્યુસ
drinking water|water bottle|mineral water|pani|paani|पानी|પાણી + bisleri
corn flakes|cornflakes|cereal
oats|ओट्स|ઓટ્સ
dry fruit|dry fruits|meva|suko mevo|मेवा|સૂકો મેવો
almond|almonds|badam|बादाम|બદામ
cashew|cashews|kaju|काजू|કાજુ
raisin|raisins|kishmish|draksh|किशमिश|દ્રાક્ષ
walnut|walnuts|akhrot|अखरोट|અખરોટ
dates|khajur|खजूर|ખજૂર
peanut|peanuts|groundnut|sing?|singdana|mungfali|मूंगफली|સીંગ
vegetable|vegetables|sabji|sabzi|shaak|shak|सब्ज़ी|શાક
fruit|fruits|phal|fal?|फल|ફળ
potato|potatoes|aloo|alu|aalu|batata|bateta|bataka|आलू|બટાકા|બટેટા
onion|onions|pyaz|pyaaz|kanda|dungli|dungri|dungali|प्याज|ડુંગળી
tomato|tomatoes|tamatar|tameta|tamata|tamoto|टमाटर|ટામેટા
okra|bhindi|bhinda|lady finger|ladyfinger|भिंडी|ભીંડા
cauliflower|gobi|gobhi|phool gobi|fulavar|flower?|फूलगोभी|ફુલાવર
cabbage|patta gobi|patta gobhi|kobi|kobij|पत्ता गोभी|કોબીજ
carrot|carrots|gajar|गाजर|ગાજર
cucumber|kheera|kakdi|khira|खीरा|કાકડી
brinjal|eggplant|baingan|ringan|ringna|बैंगन|રીંગણ
bottle gourd|lauki|dudhi|doodhi|लौकी|દૂધી
bitter gourd|karela|करेला|કારેલા
spinach|palak|पालक|પાલક
fenugreek|methi|मेथी|મેથી
capsicum|shimla mirch|simla mirch|शिमला मिर्च|કેપ્સિકમ
peas|matar|vatana|green peas|मटर|વટાણા
ginger|adrak|adu?|aadu|अदरक|આદુ
garlic|lasan|lahsun|lasun|लहसुन|લસણ
green chilli|green chillies|chilli|chillies|hari mirch|mirchi|mirch|lila marcha|हरी मिर्च|લીલા મરચાં
coriander|dhaniya|dhania|kothmir|kothmeer|dhana|धनिया|કોથમીર
curry leaves|kadi patta|limdo|करी पत्ता|લીમડો
mint|pudina|phudina|fudino|पुदीना|ફુદીનો
lemon|lemons|nimbu|limbu|lime?|नींबू|લીંબુ
banana|bananas|kela|kelaa|केला|કેળા
apple|apples|seb|safarjan|saferjan|सेब|સફરજન
mango|mangoes|aam|keri|kesar keri|आम|કેરી
orange|oranges|santra|narangi|संतरा|નારંગી|સંતરા
grape|grapes|angur|angoor|अंगूर|દ્રાક્ષ
pomegranate|anar|dadam|अनार|દાડમ
guava|amrud|amrood|jamfal|jamphal|अमरूद|જામફળ
papaya|papita|papaiya|पपीता|પપૈયું
watermelon|tarbuj|tarbooj|tarbuch|तरबूज|તરબૂચ
coconut|nariyal|nariyel|naliyer|नारियल|નાળિયેર
soap|sabun|saboon|sabu|bath soap|साबुन|સાબુ
handwash|hand wash|liquid handwash
face wash|facewash
shampoo|shampu|champu|शैम्पू|શેમ્પૂ
toothpaste|tooth paste|tuthpest|manjan|टूथपेस्ट|ટૂથપેસ્ટ
toothbrush|tooth brush|brush?|टूथब्रश|ટૂથબ્રશ
colgate|kolget|colget
detergent|washing powder|kapda dhone ka powder|laundry|कपड़े धोने का|કપડાં ધોવાનો + surf|surf excel
dishwash|dish wash|bartan|vasan|vasan no sabu|बर्तन|વાસણ + vim
floor cleaner|phenyl|pocha|potu|फिनाइल|ફિનાઇલ + lizol
toilet cleaner + harpic
mosquito|machhar|machar|mosquito repellent|मच्छर|મચ્છર + good knight|all out?
incense|agarbatti|agarbati|dhoop|अगरबत्ती|અગરબત્તી
matchbox|match box|matches|machis|माचिस|માચીસ
battery|batteries|cell?|sell?|बैटरी|બેટરી
diaper|diapers|nappy|nappies|डायपर|ડાયપર + pampers|huggies
sanitary pad|sanitary pads|sanitary napkin|sanitary napkins|pads|पैड|પેડ + whisper|stayfree
petroleum jelly + vaseline|veslin|वैसलीन|વેસેલિન
lotion|body lotion|moisturiser|moisturizer|moisturising cream|लोशन|લોશન
talcum powder|talc|talcum|पाउडर|પાવડર
deodorant|deo|perfume|body spray|scent|डियो|ડિઓ
antiseptic + dettol|savlon|डेटॉल|ડેટોલ
sanitizer|sanitiser|hand sanitizer|सैनिटाइज़र|સેનિટાઇઝર
bandage|bandages|band aid|bandaid|patti?|पट्टी?|પટ્ટી?
balm|bam?|pain balm|बाम|બામ + vicks|vix
paracetamol|पैरासिटामोल|પેરાસિટામોલ + crocin|dolo|dolo 650|calpol
cough syrup|khansi ki dawa|khansi|udhras|खांसी की दवा|ઉધરસ
ors|glucose powder|glucose|ग्लूकोज|ગ્લુકોઝ + electral|glucon d
health drink + horlicks|horlics|bournvita|bornvita|complan|boost?
chyawanprash|chyavanprash|chavanprash|chawanprash|च्यवनप्राश|ચ્યવનપ્રાશ
`;
/** Words around the thing itself. Dropped when something else was typed too: "1 kg aloo", "fresh milk near me". */
const FILLERS = new Set(["the", "a", "an", "and", "of", "for", "with", "in", "near", "me", "my", "buy", "order", "price", "best", "fresh", "ka", "ki", "ke", "no", "nu", "ni", "na"]);
/** "1 kg", "500ml": pack sizes are not part of a product's name. "7up", "5 star" and "dolo 650" stay. */
const PACK_SIZE = /(?<![\p{L}\p{N}])\d+(?:[.,]\d+)?\s*(?:kgs?|gms?|g|grams?|ml|l|ltr|lit(?:re|er)s?|pcs?|packs?|packets?)(?![\p{L}\p{N}])/giu;
const MAX_TERMS = 8;
const LONGEST_PHRASE = 4;
/** Lower case, and every sign a space: "Parle-G" and "parle g" are the same. The SQL side does the same (SEARCH_SIGNS). */
function normalizeSearch(text) {
    return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}
const sameThing = new Map();
const brandWords = new Set();
for (const line of SAME_THING.trim().split("\n")) {
    const [things = "", brands] = line.split("+");
    const brandNames = brands ? brands.split("|").map(normalizeSearch) : [];
    for (const brand of brandNames)
        brandWords.add(brand);
    const words = [...things.split("|").map(normalizeSearch), ...brandNames];
    const ambiguous = new Set(line.split(/[|+]/).filter((word) => word.trim().endsWith("?")).map(normalizeSearch));
    for (const word of words) {
        const others = sameThing.get(word) ?? new Set();
        for (const other of words)
            if (other !== word && !ambiguous.has(other))
                others.add(other);
        sameThing.set(word, others);
    }
}
/** "fresh chai patti 500 g" -> [chai patti (tea, cha, ...)]. Every term has to be found in a product. */
function parseSearch(text) {
    const words = normalizeSearch(text.replace(PACK_SIZE, " ") || text).split(" ").filter(Boolean);
    if (words.length === 0)
        words.push(...normalizeSearch(text).split(" ").filter(Boolean));
    const terms = [];
    for (let at = 0; at < words.length;) {
        let length = Math.min(LONGEST_PHRASE, words.length - at);
        while (length > 1 && !sameThing.has(words.slice(at, at + length).join(" ")))
            length -= 1;
        const typed = words.slice(at, at + length).join(" ");
        if (!terms.some((term) => term.typed === typed))
            terms.push({ typed, others: [...(sameThing.get(typed) ?? [])] });
        at += length;
    }
    const meaningful = terms.filter((term) => !FILLERS.has(term.typed));
    return (meaningful.length > 0 ? meaningful : terms).slice(0, MAX_TERMS);
}
/** The signs normalizeSearch turns into spaces, for the SQL that prepares the shop's own words. */
exports.SEARCH_SIGNS = ["-", ",", ".", "&", "(", ")", "/", "'", "\u2019", "+", ":", "%", "\""];
// Not "chaas" (buttermilk), which would become "chaa" (tea).
const singular = (word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("aas") ? word.slice(0, -1) : word);
const toWords = (text) => normalizeSearch(text ?? "").split(" ").filter(Boolean).map(singular);
const hasPhrase = (words, phrase) => words.some((_, start) => phrase.every((word, offset) => words[start + offset] === word));
/** Up to 24 ways to say the whole query, the typed one first. */
function waysToSay(terms) {
    let ways = [""];
    for (const term of terms) {
        ways = [term.typed, ...term.others].flatMap((words) => ways.map((way) => `${way} ${words}`)).slice(0, 24);
    }
    return ways.map((way) => toWords(way));
}
/**
 * How well a product answers the search, highest first: its category IS the thing ("Milk") > the
 * category mentions it > the name ends with it ("Toned Milk") > whole words in the name ("Milk
 * Bread") > a word starting with it ("Milkmaid") > anything else that matched. Without this,
 * "milk" listed Cadbury Dairy Milk Silk before Amul Taaza Toned Milk.
 */
function searchRelevance(product, terms) {
    const category = toWords(product.category);
    // "Banana (Robusta)" is a banana.
    const name = toWords(product.name.replace(/\(.*?\)/g, " ") || product.name);
    let asTyped = 0;
    let best = 0;
    waysToSay(terms).forEach((words, index) => {
        if (words.length === 0)
            return;
        const last = words[words.length - 1];
        const named = words.every((word) => name.includes(word)) ? 1 : 0;
        let score = 10;
        if (category.join(" ") === words.join(" ") || name.join(" ") === words.join(" "))
            score = 100 + named;
        else if (hasPhrase(category, words))
            score = 60 + named;
        else if (words.length > 1 && category.join(" ") === last)
            score = 55 + named;
        else if (name.slice(-words.length).join(" ") === words.join(" "))
            score = 50;
        else if (hasPhrase(name, words))
            score = 40;
        else if (named)
            score = 30;
        else if (name.some((word) => word.startsWith(words[0])))
            score = 20;
        if (index === 0)
            asTyped = score;
        best = Math.max(best, score);
    });
    // A brand as typed comes before other words for the same thing; an everyday word only when the
    // product is that thing, not just named after it.
    const brandTyped = terms.every((term) => term.others.length === 0 || brandWords.has(term.typed));
    return asTyped >= (brandTyped ? 30 : 50) ? 200 + asTyped : best;
}
/** Edit distance that also counts two swapped neighbours ("mlik") as one slip. */
function typingSlips(a, b) {
    const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
    for (let i = 1; i <= a.length; i += 1) {
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
                rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
        }
    }
    return rows[a.length][b.length];
}
/**
 * The search with its typing slips put right, from the words these shops use (`names`) and the list
 * above; null when there is nothing to put right. Only for a search that found nothing, so a real
 * word is never "corrected" into another one the shop happens to sell.
 */
function correctSearch(text, names) {
    const known = new Map();
    for (const name of names)
        for (const word of normalizeSearch(name).split(" "))
            known.set(word, (known.get(word) ?? 0) + 1);
    for (const phrase of sameThing.keys())
        for (const word of phrase.split(" "))
            if (!known.has(word))
                known.set(word, 0);
    let changed = false;
    const words = normalizeSearch(text).split(" ").filter(Boolean).map((word) => {
        if (word.length < 4 || known.has(word) || known.has(singular(word)) || /\d/.test(word))
            return word;
        const allowed = word.length >= 8 ? 2 : 1;
        let best = null;
        for (const [candidate, uses] of known) {
            if (candidate[0] !== word[0] || candidate.length < 4 || Math.abs(candidate.length - word.length) > allowed)
                continue;
            const slips = typingSlips(word, candidate);
            if (slips <= allowed && (!best || slips < best.slips || (slips === best.slips && uses > best.uses)))
                best = { word: candidate, slips, uses };
        }
        if (!best)
            return word;
        changed = true;
        return best.word;
    });
    return changed ? words.join(" ") : null;
}
