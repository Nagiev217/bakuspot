# BakuSpot — Məxfilik siyasəti

Qüvvəyə minmə tarixi: 10 oktyabr 2026-cı il

Burada BakuSpot tətbiqinin hansı məlumatları topladığı, bunların nə üçün
lazım olduğu və onları necə idarə edə biləcəyiniz izah olunur. Nəsə aydın
deyilsə, aşağıdakı ünvana yazın.

## Məlumatların operatoru

Maya Nagieva, fiziki şəxs, BakuSpot tətbiqinin tərtibatçısı.
Bakı, Azərbaycan.
Əlaqə: bakuspot.az@gmail.com

## Hansı məlumatlar toplanır

**Qeydiyyat zamanı** (müştəri və ya salon sahibi): e-poçt, ad, interfeys
dili və şifrə. Şifrə yalnız şifrələnmiş şəkildə saxlanılır (Supabase Auth) —
biz onu görmürük.

**Tətbiqdən istifadə zamanı:**
- Telefon — profildə və ya yazılış zamanı göstərmisinizsə. Yazıldığınız
  salon yazılışla bağlı sizinlə əlaqə saxlamaq üçün adınızı və telefonunuzu
  görür.
- Yazılışlar — xidmət, usta, tarix və vaxt, status (müraciət, təsdiqlənib,
  ləğv edilib, tamamlanıb).
- Seçilmiş salonlar.
- Rəylər — salon haqqında qiymət və rəy mətni. Rəy açıqdır: onu bütün
  istifadəçilər adınızla birlikdə görür.
- Rəylərə şikayətlər — hansı rəyi və hansı səbəbdən qeyd etdiyiniz.
  Şikayətləri yalnız administrator görür.
- Cihazın push-tokeni — yazılışların təsdiqini və xatırlatmaları göndərmək
  üçün. Yalnız bildirişlərə icazə verdikdən sonra soruşulur.
- Fotolar — salon sahibi və ya usta olaraq salonun, ustaların və ya öz
  fotonuzu yükləyirsinizsə.

**Salonun məlumatları** (sahiblər üçün): ad, kateqoriya, şəhər, rayon,
ünvan, xəritədə yer, telefon, təsvir, fotolar, qiymətləri ilə xidmətlər,
ustalar, iş cədvəli. Bu, biznesin açıq profilidir — onu tətbiqin bütün
istifadəçiləri görür.

**Məkan.** Cihazın məkanı yalnız sizin icazənizlə və yalnız telefonun
özündə istifadə olunur — yaxınlıqdakı salonları və onlara olan məsafəni
göstərmək üçün. Məkanınız serverimizə ötürülmür və saxlanılmır. İstisna —
salon sahibi: salonu xəritədə qeyd edərkən «Mənim yerim» düyməsini
bassa, salonun koordinatları onun açıq profilinin bir hissəsi kimi
saxlanılır.

**Nə toplamırıq:** ödəniş məlumatları (ödəniş yerində, birbaşa salona),
reklam identifikatorları. Sizi tətbiqlər arasında izləyən reklam və
analitika SDK-larından istifadə etmirik.

## Bu məlumatlar nə üçün lazımdır

- Xidmətə yazıla bilməyiniz və yazılışlarınızı görməyiniz üçün.
- Salonun kimin, hansı ustaya və hansı vaxta yazıldığını görməsi üçün.
- Yazılışın təsdiqi, dəyişikliyi və xatırlatmaları göndərmək üçün.
- Salonların kataloqunu, reytinqləri və rəyləri göstərmək üçün.
- Rəyləri moderasiya etmək və istifadəçiləri təhqir və spamdan qorumaq üçün.

Məlumatlar satılmır və marketinq məqsədilə üçüncü şəxslərə verilmir.

## Məlumatları bizim tapşırığımızla kim emal edir

- **Supabase** — verilənlər bazası, hesablar və fotoların saxlanması
  (Amazon Web Services infrastrukturu, Frankfurt regionu, Avropa İttifaqı).
- **Expo (Expo Push Service), Apple Push Notification service və Google
  Firebase Cloud Messaging** — push-bildirişlərin çatdırılması. Onlara
  push-token və bildirişin mətni ötürülür.
- **Apple Maps / Google Maps** — xəritənin göstərilməsi. Ünvan axtarışı və
  xəritədəki nöqtəyə görə ünvanın müəyyən edilməsi telefonun sistem
  xidmətləri ilə həyata keçirilir.

## Məlumatlar nə qədər saxlanılır

Hesab aktiv olduğu müddətdə. Gəlişlər haqqında yazılışlar daha uzun
saxlanılır — salona gəliş tarixçəsi kimi lazımdır; hesabınız silindikdən
sonra onlar anonimləşdirilir (aşağıya baxın).

## Hüquqlarınız

- **Profil məlumatlarını dəyişmək** — tətbiqdə: Profil → Dəyiş.
- **Hesabı silmək** — tətbiqdə: Profil → Hesabı sil. Silinmə geri
  qaytarılmır və dərhal baş verir, dəstəyə müraciət etmədən. E-poçt, ad,
  telefon və fotolar tamamilə silinir. Gəlişləriniz haqqında yazılışlar
  salonlarda anonim tarixçə kimi qalır («Silinmiş istifadəçi», ad və
  telefon olmadan). Rəyləriniz adınız olmadan qalır.
- **Salon sahibi** də hesabını özü silə bilər. Bu zaman salon bağlanır və
  kataloqdan çıxarılır, gələcək yazılışlar ləğv edilir (müştərilər bildiriş
  alır), ustaların girişi bağlanır. Gəliş tarixçəsi saxlanılır.
- **Məlumatlarınızla bağlı suallar, surət və ya silinmə tələbi** —
  bakuspot.az@gmail.com ünvanına yazın, 30 gün ərzində cavab verəcəyik.

## Uşaqlar

Tətbiq 16 yaşdan kiçik uşaqlar üçün nəzərdə tutulmayıb. Biz bilərəkdən
uşaqlar haqqında məlumat toplamırıq. Uşağın bizə məlumat verdiyini
düşünürsünüzsə, bizə yazın — onları siləcəyik.

## Siyasətin dəyişməsi

Əhəmiyyətli dəyişikliklər barədə tətbiqdə xəbər verəcəyik. Aktual versiya
həmişə tətbiqdəki keçid üzrə əlçatandır: Profil → Kömək → Məxfilik siyasəti.
