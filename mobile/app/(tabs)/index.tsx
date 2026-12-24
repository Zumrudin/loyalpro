import { useState } from 'react';
import { ActivityIndicator, Button, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

const origin = (process.env.EXPO_PUBLIC_API_URL || (Platform.OS === 'web' ? '' : 'https://zumrudin.ru')).replace(/\/$/, '');
type Visit = { id: number; serviceName: string | null; specialistName: string | null; dateTime: string; status: string; withinActionWindow: boolean; payment?: {total:number;paid:number;due:number} };
const labels: Record<string,string> = { waiting:'Ожидает подтверждения', confirmed:'Подтверждена', completed:'Визит состоялся', arrived:'Визит состоялся', no_show:'Отменена' };
const format = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long',year:'numeric',hour:'2-digit',minute:'2-digit'});

export default function Appointments() {
  const [phone,setPhone] = useState('');
  const [otp,setOtp] = useState('');
  const [verify,setVerify] = useState(false);
  const [telegram,setTelegram] = useState('');
  const [token,setToken] = useState('');
  const [visits,setVisits] = useState<Visit[]>([]);
  const [visit,setVisit] = useState<Visit | null>(null);
  const [date,setDate] = useState('');
  const [times,setTimes] = useState<string[] | null>(null);
  const [time,setTime] = useState('');
  const [cancel,setCancel] = useState(false);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  function reset() { setToken(''); setVisits([]); setVisit(null); setOtp(''); setVerify(false); setTelegram(''); }
  async function api(path:string, body?:object, bearer=token) {
    const response = await fetch(origin+'/api/mobile/'+path,{
      method:body ? 'POST' : 'GET',headers:{'Content-Type':'application/json',...(bearer ? {Authorization:'Bearer '+bearer} : {})},
      ...(body ? {body:JSON.stringify(body)} : {})
    });
    const data = await response.json();
    if (!response.ok) {
      if (response.status===401 && bearer) reset();
      throw new Error(data.error || 'Сервис временно недоступен.');
    }
    return data;
  }
  async function run(action:()=>Promise<void>) {
    if (busy) return;
    setBusy(true); setMessage('');
    try { await action(); } catch (e) { setMessage(e instanceof Error ? e.message : 'Не удалось выполнить запрос.'); }
    finally { setBusy(false); }
  }
  const button = (title:string, action:()=>Promise<void>, disabled=false) =>
    <Button key={title} title={title} disabled={busy || disabled} onPress={()=>run(action)} />;
  async function reload(bearer=token) {
    setVisits((await api('client/bookings',undefined,bearer)).bookings);
  }
  async function open(id:number) {
    const result = await api('client/bookings/'+id);
    setVisit(result.booking); setDate(''); setTimes(null); setTime(''); setCancel(false);
  }
  const path = 'client/bookings/'+visit?.id;
  async function save(action:string,body={}) {
    await api(path+'/'+action,body);
    setVisit(null); await reload();
  }
  const actionable = visit && ['waiting','confirmed'].includes(visit.status) && Date.parse(visit.dateTime)>Date.now();
  return <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
    <Text style={styles.heading}>{token ? (visit ? 'Карточка записи' : 'Мои записи') : 'Вход в LoyalPro'}</Text>
    {!token ? <>
      <Text>Номер телефона</Text>
      <TextInput style={styles.field} keyboardType="phone-pad" autoComplete="tel" value={phone} editable={!verify && !busy} onChangeText={setPhone} />
      {verify ? <>
        <Text>Введите код из Telegram</Text>
        <TextInput style={styles.field} keyboardType="number-pad" value={otp} maxLength={6} editable={!busy} onChangeText={setOtp} />
        {!!telegram && button('Открыть Telegram',async()=>{await Linking.openURL(telegram);})}
        {button('Войти',async()=>{
          const data = await api('auth/verify-otp',{phone,otp});
          setToken(data.token); setOtp(''); await reload(data.token);
        },otp.length!==6)}
        {button('Изменить номер',async()=>{setVerify(false);setOtp('');})}
      </> : button('Получить код',async()=>{
        const data = await api('auth/login',{phone});
        setPhone(data.phone); setVerify(true); setTelegram(/^https:\/\/t\.me\//.test(data.telegramLink) ? data.telegramLink : '');
      },!phone.trim())}
    </> : visit ? <>
      <Text style={styles.title}>{visit.serviceName || 'Приём'}</Text>
      <Text>{format.format(new Date(visit.dateTime))} · МСК</Text>
      <Text>{visit.specialistName}</Text><Text>{labels[visit.status] || visit.status}</Text>
      {visit.payment && <Text>Сумма {visit.payment.total} ₽ · Оплачено {visit.payment.paid} ₽ · Остаток {visit.payment.due} ₽</Text>}
      {actionable && <>
        {visit.status==='waiting' && visit.withinActionWindow && button('Подтвердить визит',()=>save('confirm'))}
        <Text>Дата переноса (ГГГГ-ММ-ДД)</Text>
        <TextInput style={styles.field} value={date} editable={!busy} maxLength={10} onChangeText={v=>{setDate(v);setTimes(null);setTime('');}} />
        {button('Выбрать время',async()=>{setTime('');setTimes((await api(path+'/slots?date='+encodeURIComponent(date))).slots);},!/^\d{4}-\d{2}-\d{2}$/.test(date))}
        {times?.length===0 && <Text>На эту дату нет свободного времени.</Text>}
        <View style={styles.times}>{times?.map(t=>button(t,async()=>setTime(t),time===t))}</View>
        {!!time && button('Перенести на '+time,()=>save('reschedule',{newDateTime:date+'T'+time+':00+03:00'}))}
        {cancel ? <><Text>Отменить этот визит?</Text>{button('Да, отменить',()=>save('cancel'))}{button('Оставить запись',async()=>setCancel(false))}</> :
          button('Отменить запись',async()=>setCancel(true))}
      </>}
      {button('К списку',async()=>{setVisit(null);await reload();})}
    </> : <>
      {!busy && visits.length===0 && !message && <Text>Записей пока нет.</Text>}
      {visits.map(v=><View key={v.id} style={styles.card}>
        <Text style={styles.title}>{v.serviceName || 'Приём'}</Text>
        <Text>{format.format(new Date(v.dateTime))} · МСК</Text><Text>{labels[v.status] || v.status}</Text>
        {button('Открыть запись',()=>open(v.id))}
      </View>)}
      {button('Обновить',()=>reload())}
      {button('Выйти',async()=>{try {await api('auth/logout',{});} finally {reset();}})}
    </>}
    {busy && <ActivityIndicator />}
    {!!message && <Text accessibilityLiveRegion="polite">{message}</Text>}
  </ScrollView>;
}
const styles = StyleSheet.create({page:{paddingHorizontal:20,paddingVertical:48,gap:12,backgroundColor:'white',flexGrow:1},
  heading:{fontSize:28,fontWeight:'700'},title:{fontSize:19,fontWeight:'600'},field:{borderWidth:1,borderColor:'#9aa6a6',padding:12,borderRadius:8},
  card:{padding:14,gap:6,borderWidth:1,borderColor:'#d6dfdc',borderRadius:10},times:{flexDirection:'row',flexWrap:'wrap',gap:6}});
