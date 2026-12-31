/**
 * Localised error messages, keyed by error code (#157).
 *
 * Every error body keeps the same shape (see `ProblemDetails`) and the same
 * machine-readable `error` code; only the human-readable `detail` and
 * `message` change with the request's `Accept-Language`. The app is being
 * translated into French and Swahili, and users see API errors through the
 * app, so the message they read should be in their language.
 *
 * Two rules keep this safe:
 *
 * - **English never changes.** For `en` (the default, and the fallback for
 *   any unsupported or missing header) the message thrown by the route wins
 *   verbatim, so no existing client, test or log pipeline sees a diff.
 * - **Codes never change.** A catalogue entry translates the message for a
 *   code; a code with no entry falls back to the thrown message. Clients
 *   switch behaviour on `error`, never on `message`.
 */

/** Languages the API answers error messages in. */
export const SUPPORTED_LANGUAGES = ['en', 'fr', 'sw', 'pt', 'ha', 'yo', 'ig', 'ar'] as const;

export type Language = (typeof SUPPORTED_LANGUAGES)[number];

/** What an unreadable or absent Accept-Language resolves to. */
export const DEFAULT_LANGUAGE: Language = 'en';

/**
 * Message per error code, per language.
 *
 * The keys are the `error` codes the API can emit: the envelope's own
 * (`internal_error`, `database_unavailable`, `rate_limited`, `bad_request`,
 * `route_not_found`, `method_not_allowed`) and every `ApiError` code thrown by
 * the routes. `{method}`, `{url}`, `{path}`, `{allowed}`, `{seconds}`,
 * `{filters}` and `{fields}` are filled in by
 * `errorMessage`, so a localised message never loses the dynamic part. The
 * English catalogue exists for completeness — English responses use the
 * message the route threw (see `errorMessage`),
 * so a code whose English carries a runtime value (`stream_full`) is only
 * listed where it is translated.
 */
const CATALOGUES: Record<Language, Record<string, string>> = {
  en: {
    attester_not_found: 'Attester not found',
    sponsor_not_found: 'Sponsor not found',
    failure_not_found: 'Failure not found',
    unauthorized: 'An operator API key is required',
    invalid_limit: 'limit must be an integer between 1 and 100',
    unknown_fields: 'Unknown fields: {fields}',
    internal_error: 'Internal server error',
    database_unavailable: 'Database is unavailable, retry in {seconds} seconds',
    rate_limited: 'Too many requests',
    bad_request: 'Bad request',
    payload_too_large: 'Request body is too large',
    payload_too_deep: 'JSON nesting depth exceeds maximum allowed',
    route_not_found: 'Route {method} {url} not found',
    method_not_allowed: 'Method {method} not allowed for {path}; allowed: {allowed}',
    invalid_query: 'Invalid query parameters',
    invalid_cursor: 'Invalid cursor',
    invalid_code: 'code must be a non-negative integer',
    provider_not_found: 'Provider not found',
    service_not_found: 'Service not found',
    receipt_not_found: 'Receipt not found',
    voucher_not_found: 'Voucher not found',
    dispute_not_found: 'Dispute not found',
    maintenance_mode: 'Service is undergoing maintenance, retry in {seconds} seconds',
    filter_required: 'Provide at least one of: {filters}',
    invalid_url: 'Invalid URL',
    webhook_subscription_exists: 'A webhook subscription already exists for this URL',
    webhook_subscription_not_found: 'Webhook subscription not found',
    unsupported_api_version: 'API version not supported',
    webhook_delivery_not_found: 'Webhook delivery not found',
    webhook_delivery_not_failed: 'Only abandoned webhook deliveries can be retried',
    admin_disabled: 'Admin API is disabled because ADMIN_SIGNING_SECRET is not configured',
    admin_signature_required: 'Signed admin request headers are required',
    admin_signature_invalid: 'Admin request signature is invalid',
    indexer_not_initialized: 'Indexer state has not been initialized',
  },
  fr: {
    attester_not_found: 'Attestateur introuvable',
    sponsor_not_found: 'Sponsor introuvable',
    failure_not_found: 'Échec introuvable',
    unauthorized: 'Une clé API opérateur est requise',
    invalid_limit: 'limit doit être un entier compris entre 1 et 100',
    unknown_fields: 'Champs inconnus : {fields}',
    internal_error: 'Erreur interne du serveur',
    database_unavailable: 'La base de données est indisponible, réessayez dans {seconds} secondes',
    maintenance_mode: 'Le service est en maintenance, réessayez dans {seconds} secondes',
    rate_limited: 'Trop de requêtes',
    bad_request: 'Requête invalide',
    payload_too_large: 'Le corps de la requête est trop volumineux',
    payload_too_deep: 'La profondeur d’imbrication JSON dépasse la limite autorisée',
    route_not_found: 'Route {method} {url} introuvable',
    method_not_allowed:
      'La méthode {method} n’est pas autorisée pour {path} ; méthodes autorisées : {allowed}',
    invalid_query: 'Paramètres de requête invalides',
    invalid_cursor: 'Curseur invalide',
    invalid_code: 'le code doit être un entier non négatif',
    provider_not_found: 'Prestataire introuvable',
    service_not_found: 'Service introuvable',
    receipt_not_found: 'Reçu introuvable',
    voucher_not_found: 'Bon de soins introuvable',
    dispute_not_found: 'Litige introuvable',
    filter_required: 'Fournissez au moins l’un des éléments suivants : {filters}',
    invalid_url: 'URL invalide',
    webhook_subscription_exists: 'Un abonnement webhook existe déjà pour cette URL',
    webhook_subscription_not_found: 'Abonnement webhook introuvable',
    unsupported_api_version: 'Version d’API non prise en charge',
    webhook_delivery_not_found: 'Livraison webhook introuvable',
    webhook_delivery_not_failed: 'Seules les livraisons webhook abandonnées peuvent être relancées',
    admin_disabled:
      'L’API d’administration est désactivée car ADMIN_SIGNING_SECRET n’est pas configuré',
    admin_signature_required: 'Les en-têtes signés de la requête d’administration sont requis',
    admin_signature_invalid: 'La signature de la requête d’administration est invalide',
    indexer_not_initialized: 'L’état de l’indexeur n’a pas été initialisé',
    stream_full: 'Cette instance détient déjà trop de flux ouverts ; réessayez dans un instant.',
  },
  sw: {
    attester_not_found: 'Mthibitishaji hayupatikani',
    sponsor_not_found: 'Mfadhili hayupatikani',
    failure_not_found: 'Hitilafu haipatikani',
    unauthorized: 'Ufunguo wa API wa opereta unahitajika',
    invalid_limit: 'limit lazima iwe namba nzima kati ya 1 na 100',
    unknown_fields: 'Sehemu zisizojulikana: {fields}',
    internal_error: 'Hitilafuo ya ndani ya seva',
    database_unavailable: 'Hifadhidata haipatikani, jaribu tena baada ya sekunde {seconds}',
    maintenance_mode: 'Huduma inafanyiwa matengenezo, jaribu tena baada ya sekunde {seconds}',
    rate_limited: 'Maombi mengi mno',
    bad_request: 'Ombi lisilokubalika',
    payload_too_large: 'Ukubwa wa mwili wa ombi umezidi kikomo',
    payload_too_deep: 'Kina cha muundo wa JSON kimezidi kikomo kinachoruhusiwa',
    route_not_found: 'Njia {method} {url} haipatikani',
    method_not_allowed: 'Njia {method} hairuhusiwi kwa {path}; njia zinazoruhusiwa: {allowed}',
    invalid_query: 'Vipimo vya hoja visivyo sahihi',
    invalid_cursor: 'Mwelekeo (cursor) si sahihi',
    invalid_code: 'msimbo lazima uwe namba nzima isiyo hasi',
    provider_not_found: 'Mtoaji huduma hayupatikani',
    service_not_found: 'Huduma haipatikani',
    receipt_not_found: 'Risiti haipatikani',
    voucher_not_found: 'Cheti haipatikani',
    dispute_not_found: 'Mgogoro haupatikani',
    filter_required: 'Toa angalau moja kati ya: {filters}',
    invalid_url: 'URL si sahihi',
    webhook_subscription_exists: 'Usajili wa webhook tayari upo kwa URL hii',
    webhook_subscription_not_found: 'Usajili wa webhook haupatikani',
    unsupported_api_version: 'Toleo la API halitumiki',
    webhook_delivery_not_found: 'Uwasilishaji wa webhook haupatikani',
    webhook_delivery_not_failed:
      'Ni uwasilishaji wa webhook ulioachwa pekee unaoweza kujaribiwa tena',
    admin_disabled: 'API ya msimamizi imezimwa kwa sababu ADMIN_SIGNING_SECRET haijasanidiwa',
    admin_signature_required: 'Vichwa vya ombi vya msimamizi vilivyosainiwa vinahitajika',
    admin_signature_invalid: 'Sahihi ya ombi la msimamizi si sahihi',
    indexer_not_initialized: 'Hali ya kielekezi haijaanzishwa',
    stream_full: 'Kiolesura hiki kina mifumo mingi mno iliyowazi; jaribu tena baada ya muda mfupi.',
  },
  pt: {
    attester_not_found: 'Atestador não encontrado',
    sponsor_not_found: 'Patrocinador não encontrado',
    failure_not_found: 'Falha não encontrada',
    unauthorized: 'É necessária uma chave de API de operador',
    invalid_limit: 'limit tem de ser um inteiro entre 1 e 100',
    unknown_fields: 'Campos desconhecidos: {fields}',
    internal_error: 'Erro interno do servidor',
    database_unavailable: 'Base de dados indisponível, tente novamente em {seconds} segundos',
    maintenance_mode: 'O serviço está em manutenção, tente novamente em {seconds} segundos',
    rate_limited: 'Demasiadas pedidos',
    bad_request: 'Pedido inválido',
    payload_too_large: 'O corpo do pedido excede o tamanho máximo permitido',
    payload_too_deep: 'A profundidade de aninhamento JSON excede o máximo permitido',
    route_not_found: 'Rota {method} {url} não encontrada',
    method_not_allowed: 'O método {method} não é permitido para {path}; permitidos: {allowed}',
    invalid_query: 'Parâmetros de consulta inválidos',
    invalid_cursor: 'Cursor inválido',
    invalid_code: 'o código tem de ser um inteiro não negativo',
    provider_not_found: 'Prestador não encontrado',
    service_not_found: 'Serviço não encontrado',
    receipt_not_found: 'Recibo não encontrado',
    voucher_not_found: 'Vale de saúde não encontrado',
    dispute_not_found: 'Disputa não encontrada',
    filter_required: 'Forneça pelo menos um dos seguintes: {filters}',
    invalid_url: 'URL inválido',
    webhook_subscription_exists: 'Já existe uma subscrição de webhook para este URL',
    webhook_subscription_not_found: 'Subscrição de webhook não encontrada',
    unsupported_api_version: 'Versão da API não suportada',
    webhook_delivery_not_found: 'Entrega de webhook não encontrada',
    webhook_delivery_not_failed: 'Só é possível repetir entregas de webhook abandonadas',
    admin_disabled:
      'A API de administração está desativada porque ADMIN_SIGNING_SECRET não está configurado',
    admin_signature_required: 'São necessários cabeçalhos assinados do pedido de administração',
    admin_signature_invalid: 'A assinatura do pedido de administração é inválida',
    indexer_not_initialized: 'O estado do indexador não foi inicializado',
    stream_full: 'Esta instância já tem demasiados fluxos abertos; tente novamente em breve.',
  },
  ha: {
    attester_not_found: 'Ba a samu mai tabbatarwa ba',
    sponsor_not_found: 'Ba a samu mai ɗaukar nauyi ba',
    failure_not_found: 'Ba a samu gazawar ba',
    unauthorized: 'Ana buƙatar maɓallin API na mai aiki',
    invalid_limit: 'limit dole ta zama lamba tsakanin 1 da 100',
    unknown_fields: 'Filaye da ba a sani ba: {fields}',
    internal_error: 'Kuskuren sabar na ciki',
    database_unavailable: 'Bayanan kula ba su samu ba, sake gwada bayan daƙiƙa {seconds}',
    rate_limited: 'Buƙatoci da yawa',
    bad_request: 'Buƙata mara inganci',
    payload_too_large: 'Girman jikin buƙata ya wuce iyaka',
    payload_too_deep: 'Zurfin tsarin JSON ya wuce iyakar da aka yarda',
    route_not_found: 'Hanya {method} {url} ba ta samu ba',
    method_not_allowed:
      'Hanya {method} ba ta halatta ga {path}; hanyoyin da aka halatta: {allowed}',
    invalid_query: 'Sigogi mara inganci',
    invalid_cursor: 'Nuni ba daidai ba',
    invalid_code: 'lambar dole ta zama lamba mai kyau wadda ba ta ɓata',
    provider_not_found: 'Ba a samu mai bayarwa ba',
    service_not_found: 'Sabis ba ta samu ba',
    receipt_not_found: 'Rasidin ba ta samu ba',
    voucher_not_found: 'Takardar izini ba ta samu ba',
    dispute_not_found: 'Ba a samu jayayya ba',
    maintenance_mode: 'Ana kula da sabis, sake gwada bayan daƙiƙa {seconds}',
    filter_required: 'Samar da akalla ɗaya daga cikin: {filters}',
    invalid_url: 'URL mara inganci',
    webhook_subscription_exists: 'Akwai riga da rijistar webhook don wannan URL',
    webhook_subscription_not_found: 'Ba a samu rijistar webhook ba',
    unsupported_api_version: 'Ba a goyon bayan wannan sigar API ba',
    webhook_delivery_not_found: 'Ba a samu isar da webhook ba',
    webhook_delivery_not_failed: 'Isar da webhook da aka watsar kawai za a iya sake gwadawa',
    admin_disabled: 'An kashe API na mai aiki saboda ba a saita ADMIN_SIGNING_SECRET ba',
    admin_signature_required: 'Ana buƙatar kanun shigarwar buƙatun mai aiki da aka sa hannu',
    admin_signature_invalid: 'Sa hannun buƙatun mai aiki ba daidai ba ne',
    indexer_not_initialized: 'Ba a fara yanayin mai jeri ba',
    stream_full:
      'Wannan misali yana riƙe da yawa na buɗaɗɗun matakai; sake gwada bayan ɗan lokaci.',
  },
  yo: {
    attester_not_found: 'Ẹlẹ́rìí kò sí',
    sponsor_not_found: 'Onígbọ̀wọ́ kò sí',
    failure_not_found: 'Ìkùnà kò sí',
    unauthorized: 'A nílò kọ́kọ́rọ́ API oníṣẹ́',
    invalid_limit: 'limit gbọdọ̀ jẹ́ nọ́mbà odidi láàárín 1 sí 100',
    unknown_fields: 'Àwọn pápá tí a kò mọ̀: {fields}',
    internal_error: 'Àṣìṣe ìmọ̀ ẹ̀rọ inú',
    database_unavailable: 'Àkójọpọ̀ dátà kò wà, gbìyànjú lẹ́ẹ̀kan sí lẹ́yìn ìṣẹ́jú {seconds}',
    rate_limited: 'Àwọn ìbéèrè pọ̀ jù',
    bad_request: 'Ìbéèrè tí kò tọ́',
    payload_too_large: 'Ìwọ̀n ara ìbéèrè ju ààlà lọ',
    payload_too_deep: 'Ìjìnlẹ̀ ìtòpọ̀ JSON ju ààlà tí a gbà lọ',
    route_not_found: 'Ọ̀nà {method} {url} kò sí',
    method_not_allowed: 'Ọ̀nà {method} kò wà fún {path}; àwọn tí a gbà: {allowed}',
    invalid_query: 'Àwọn ìpínnu ìbéèrè tí kò tọ́',
    invalid_cursor: 'Olùtọ́ka tí kò tọ́',
    invalid_code: 'kóòdù gbọdọ̀ jẹ́ nọ́mbà odidi tí kò dín',
    provider_not_found: 'Olùpèsè kò sí',
    service_not_found: 'Iṣẹ́ kò sí',
    receipt_not_found: 'Àfihàn kò sí',
    voucher_not_found: 'Àmì ìdánilójú kò sí',
    dispute_not_found: 'Àríyànjiyàn kò sí',
    maintenance_mode: 'Iṣẹ́ ń ṣe àtúnṣe, gbìyànjú lẹ́ẹ̀kan sí lẹ́yìn ìṣẹ́jú {seconds}',
    filter_required: 'Pèsè ó kéré jù ọ̀kan nínú: {filters}',
    invalid_url: 'URL tí kò tọ́',
    webhook_subscription_exists: 'Ìforúkọsílẹ̀ webhook ti wà tẹ́lẹ̀ fún URL yìí',
    webhook_subscription_not_found: 'Ìforúkọsílẹ̀ webhook kò sí',
    unsupported_api_version: 'A kò ṣe àtìlẹ́yìn fún ẹ̀yà API yìí',
    webhook_delivery_not_found: 'Ìfijíṣẹ́ webhook kò sí',
    webhook_delivery_not_failed: 'Ìfijíṣẹ́ webhook tí a ti pa tì nìkan ni a lè tún gbìyànjú',
    admin_disabled: 'A ti pa API aládàáṣeṣe mọ́ nítorí a kò ṣètò ADMIN_SIGNING_SECRET',
    admin_signature_required: 'Àwọn àkọlé ìbéèrè alábùwọ́n aládàáṣeṣe ni a nílò',
    admin_signature_invalid: 'Ìbùwọ́n ìbéèrè aládàáṣeṣe kò tọ́',
    indexer_not_initialized: 'A kò tíì bẹ̀rẹ̀ ipò atọ́ka',
    stream_full: 'Àpẹẹrẹ yìí ní ọ̀pọ̀lọpọ̀ àwọn ìsopọ̀ tí a ṣí; gbìyànjú lẹ́ẹ̀kan sí lẹ́yìn ìṣéjú díẹ̀.',
  },
  ig: {
    attester_not_found: 'Onye nkwenye adịghị',
    sponsor_not_found: 'Onye nkwado adịghị',
    failure_not_found: 'Ọdịda adịghị',
    unauthorized: 'Achọrọ igodo API onye ọrụ',
    invalid_limit: 'limit ga-abụ ọnụọgụ zuru oke n’etiti 1 na 100',
    unknown_fields: 'Ubi amaghị ama: {fields}',
    internal_error: "Njehie nke sava n'ime",
    database_unavailable: 'Ọnọdụ data adịghị, nwaa ọzọ mgbe sekọnd {seconds} gachara',
    rate_limited: 'Arịrịọ ọtụtụ karị',
    bad_request: 'Arịrịọ na-ezighi ezi',
    payload_too_large: 'Oke ahụ arịrịọ karịrị oke a kwadoro',
    payload_too_deep: 'Omimi ntinye JSON karịrị oke a kwadoro',
    route_not_found: 'Ụzọ {method} {url} adịghị',
    method_not_allowed: 'Ụzọ {method} anaghị ekwe maka {path}; ndị ekwenyere: {allowed}',
    invalid_query: 'Ihe omume enyere na-ezighi ezi',
    invalid_cursor: 'Nchọpụta na-ezighi ezi',
    invalid_code: 'koodu ga-abụ ọnụọgụ zuru oke',
    provider_not_found: 'Onye na-enye adịghị',
    service_not_found: 'Ọrụ adịghị',
    receipt_not_found: 'Ajịcha adịghị',
    voucher_not_found: 'Akwụkwọ nkwenye adịghị',
    dispute_not_found: 'Esemokwu adịghị',
    maintenance_mode: 'A na-eme ntụzi ọrụ, nwaa ọzọ mgbe sekọnd {seconds} gachara',
    filter_required: "Nyere ma ọ bụ otu n'ime ndị a: {filters}",
    invalid_url: 'URL na-ezighi ezi',
    webhook_subscription_exists: 'Ndebanye aha webhook dịlarị maka URL a',
    webhook_subscription_not_found: 'Ndebanye aha webhook adịghị',
    unsupported_api_version: 'Anaghị akwado ụdị API a',
    webhook_delivery_not_found: 'Achọtaghị nnyefe webhook',
    webhook_delivery_not_failed: 'Ọ bụ naanị nnyefe webhook a gbahapụrụ ka enwere ike ịnwaghachi',
    admin_disabled: 'Emechiri API nke onye nchịkwa n’ihi na edeghị ADMIN_SIGNING_SECRET',
    admin_signature_required: 'Achọrọ isiokwu arịrịọ ndị nyere aka bịanyere aka',
    admin_signature_invalid: 'Mbinye aka arịrịọ onye nchịkwa ezighi ezi',
    indexer_not_initialized: 'Ebidoghị ọnọdụ ndemekwe',
    stream_full: "Nlele a nọ n'olu ọtụtụ ihe n'ime ya ugbu a; nwaa ọzọ oge ntakịrị.",
  },
  ar: {
    attester_not_found: 'المُصادِق غير موجود',
    sponsor_not_found: 'الراعي غير موجود',
    failure_not_found: 'الفشل غير موجود',
    unauthorized: 'مطلوب مفتاح API للمشغّل',
    invalid_limit: 'يجب أن يكون limit عدداً صحيحاً بين 1 و100',
    unknown_fields: 'حقول غير معروفة: {fields}',
    internal_error: 'خطأ داخلي في الخادم',
    database_unavailable: 'قاعدة البيانات غير متاحة، أعد المحاولة بعد {seconds} ثانية',
    rate_limited: 'طلبات كثيرة جداً',
    bad_request: 'طلب غير صالح',
    payload_too_large: 'حجم محتوى الطلب يتجاوز الحد المسموح به',
    payload_too_deep: 'عمق تداخل JSON يتجاوز الحد الأقصى المسموح به',
    route_not_found: 'المسار {method} {url} غير موجود',
    method_not_allowed: 'الأسلوب {method} غير مسموح لـ {path}؛ المسموح به: {allowed}',
    invalid_query: 'معاملات الاستعلام غير صالحة',
    invalid_cursor: 'المؤشر غير صالح',
    invalid_code: 'يجب أن يكون الرمز عدداً صحيحاً غير سالب',
    provider_not_found: 'مقدم الخدمة غير موجود',
    service_not_found: 'الخدمة غير موجودة',
    receipt_not_found: 'الإيصال غير موجود',
    voucher_not_found: 'القسيمة غير موجودة',
    dispute_not_found: 'النزاع غير موجود',
    maintenance_mode: 'الخدمة في وضع الصيانة، أعد المحاولة بعد {seconds} ثانية',
    filter_required: 'قدّم على الأقل أحد العناصر التالية: {filters}',
    invalid_url: 'عنوان URL غير صالح',
    webhook_subscription_exists: 'يوجد اشتراك webhook بهذا العنوان بالفعل',
    webhook_subscription_not_found: 'اشتراك webhook غير موجود',
    unsupported_api_version: 'إصدار واجهة API غير مدعوم',
    webhook_delivery_not_found: 'تسليم webhook غير موجود',
    webhook_delivery_not_failed: 'لا يمكن إعادة محاولة إلا عمليات تسليم webhook المتروكة',
    admin_disabled: 'واجهة API للإدارة معطلة لأن ADMIN_SIGNING_SECRET غير مُعد',
    admin_signature_required: 'ترويسات طلب الإدارة الموقّعة مطلوبة',
    admin_signature_invalid: 'توقيع طلب الإدارة غير صالح',
    indexer_not_initialized: 'لم تتم تهيئة حالة المفهرس',
    stream_full: 'تحتفظ هذه الواجهة بعدد كبير من الاتصالات المفتوحة؛ أعد المحاولة بعد لحظات.',
  },
};

/** Extra values substituted into a catalogue template. */
export type MessageParams = Record<string, string>;

/**
 * Resolves the language for one request from its `Accept-Language` header.
 *
 * Parsed per RFC 7231: comma-separated tags, each with an optional `;q=`
 * weight, most specific first on equal weight. `fr-FR` matches `fr` (only
 * the primary subtag is compared, case-insensitively), `*` matches nothing
 * in particular and so falls through, and a tag nobody supported — or no
 * header at all — is English.
 */
export function negotiateLanguage(header: string | string[] | undefined | null): Language {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return DEFAULT_LANGUAGE;

  const candidates = raw
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const qParam = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith('q='));
      const q = qParam === undefined ? 1 : Number.parseFloat(qParam.slice(2));
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
    })
    // Most acceptable first; ties keep header order, so `fr,sw` prefers fr.
    .sort((a, b) => b.q - a.q || a.index - b.index);

  for (const { tag, q } of candidates) {
    if (q <= 0) continue;
    const primary = tag.split('-')[0];
    const match = SUPPORTED_LANGUAGES.find((l) => l === primary);
    if (match) return match;
  }
  return DEFAULT_LANGUAGE;
}

/**
 * The message for one error code in one language.
 *
 * English returns the fallback verbatim: routes own their English wording,
 * including its dynamic parts, and nothing localises on the way to an
 * English-speaking client. Any other language uses its catalogue when the
 * code has an entry (with `{placeholders}` filled from the fallback) and
 * the fallback otherwise, so an untranslated code still reads sensibly.
 */
export function errorMessage(
  code: string,
  language: Language,
  fallback: string,
  params: MessageParams = {},
): string {
  if (language === DEFAULT_LANGUAGE) return fallback;
  const template = CATALOGUES[language][code];
  if (template === undefined) return fallback;
  return interpolate(template, params, RTL_LANGUAGES.has(language));
}

/** Languages whose text runs right-to-left; LTR values are bidi-isolated. */
const RTL_LANGUAGES = new Set<Language>(['ar']);

/**
 * Fills `{name}` placeholders. The values are caller-supplied (a route
 * method, a URL, a filter list — never remote input), and an unknown
 * placeholder is left alone rather than blanked.
 *
 * When `rtl` is true, each substituted value is wrapped in Unicode Left-to-
 * Right Isolate / Pop Directional Isolate marks (U+2066 / U+2069) so that
 * LTR strings (HTTP methods, URLs, filter names) render correctly inside
 * RTL text without reversing their own characters.
 */
function interpolate(template: string, params: MessageParams, rtl = false): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return whole;
    const val = params[name]!;
    return rtl ? `\u2066${val}\u2069` : val;
  });
}

/**
 * The dynamic part of a `filter_required` message: the filter list after
 * the colon of the English fallback ("Provide at least one of: a, b" →
 * "a, b"). Used so the French and Swahili messages list the same filters
 * the route actually accepts, instead of a copy that drifts.
 */
export function filtersFrom(fallback: string): string {
  const colon = fallback.indexOf(':');
  return colon === -1 ? fallback : fallback.slice(colon + 1).trim();
}

/**
 * The codes one language has its own wording for (#481).
 *
 * Exposed so a test can hold every language to the same set: a code
 * translated into French but forgotten in Hausa would otherwise answer a
 * Hausa speaker in English with nothing to flag it.
 */
export function translatedCodes(language: Language): string[] {
  return Object.keys(CATALOGUES[language]).sort();
}

/**
 * Headers that go with a localised error body (#481).
 *
 * `Content-Language` says which language the `message` was written in, so a
 * client can tell a translated answer from the English fallback without
 * parsing it. `Vary: Accept-Language` stops a shared cache from serving one
 * client's French 404 to the next client, who asked in Swahili.
 *
 * `existingVary` is the response's current `Vary`, which compression or
 * CORS may already have set; the language is added to it, never put in its
 * place.
 */
export function languageHeaders(
  language: Language,
  existingVary?: number | string | string[],
): { 'content-language': Language; vary: string } {
  return { 'content-language': language, vary: appendVary(existingVary, 'Accept-Language') };
}

function appendVary(existing: number | string | string[] | undefined, value: string): string {
  const current = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  if (current.includes('*')) return '*';
  if (current.some((v) => v.toLowerCase() === value.toLowerCase())) return current.join(', ');
  return [...current, value].join(', ');
}
