import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { CameraView, useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { API_URL, REMINDERS, VLOG_SECONDS } from './config';

const MOODS = [
  { value: 1, emoji: '😢', label: 'Very bad' },
  { value: 2, emoji: '🙁', label: 'Bad' },
  { value: 3, emoji: '😐', label: 'Okay' },
  { value: 4, emoji: '🙂', label: 'Good' },
  { value: 5, emoji: '😄', label: 'Very good' },
];

const DEVICE_ID = `${Device.manufacturer ?? 'device'}-${Device.modelName ?? 'unknown'}`;

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

// ---------------------------------------------------------------- notifications
async function scheduleReminders() {
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('emogo', {
      name: 'EmoGo reminders',
      importance: Notifications.AndroidImportance.HIGH,
    });
  }
  const { status } = await Notifications.requestPermissionsAsync();
  if (status !== 'granted') return false;
  await Notifications.cancelAllScheduledNotificationsAsync();
  for (const { hour, minute } of REMINDERS) {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'EmoGo check-in',
        body: 'How are you feeling right now? Take 1 minute to record it.',
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DAILY,
        hour,
        minute,
        channelId: 'emogo',
      },
    });
  }
  return true;
}

// ---------------------------------------------------------------- network
async function fetchWithTimeout(url, options = {}, ms = 90000) {
  // Render free instances can take ~1 min to wake up.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const postJson = (path, body) =>
  fetchWithTimeout(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// Expo's global fetch cannot upload {uri,name,type} FormData parts, so the video
// goes through React Native's XMLHttpRequest, which reads the file natively.
function postVlog(uri, ts, sessionId) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', { uri, name: 'vlog.mp4', type: 'video/mp4' });
    form.append('ts', ts);
    form.append('device_id', DEVICE_ID);
    form.append('session_id', sessionId);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_URL}/api/vlogs`);
    xhr.timeout = 180000;
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve(JSON.parse(xhr.responseText))
        : reject(new Error(`HTTP ${xhr.status}: ${xhr.responseText}`));
    xhr.onerror = () => reject(new Error('network error'));
    xhr.ontimeout = () => reject(new Error('timeout'));
    xhr.send(form);
  });
}

async function getPosition() {
  if (!(await Location.hasServicesEnabledAsync())) {
    try {
      await Location.enableNetworkProviderAsync(); // Android: asks to turn location on
    } catch {}
  }
  try {
    return await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
  } catch (e) {
    const last = await Location.getLastKnownPositionAsync();
    if (last) return last;
    throw e;
  }
}

const pad = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------- app
export default function App() {
  const [camPerm, requestCamPerm] = useCameraPermissions();
  const [micPerm, requestMicPerm] = useMicrophonePermissions();
  const cameraRef = useRef(null);

  const [mood, setMood] = useState(null);
  const [videoUri, setVideoUri] = useState(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [recording, setRecording] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState(null); // {sentiment, gps, vlog} -> 'ok' | error string
  const [pending, setPending] = useState(null); // {ts, sessionId} of the check-in being submitted
  const [remindersOn, setRemindersOn] = useState(null);
  const [server, setServer] = useState('checking…');

  useEffect(() => {
    scheduleReminders().then(setRemindersOn).catch(() => setRemindersOn(false));
    Location.requestForegroundPermissionsAsync().catch(() => {});
    // wake up the backend early
    fetchWithTimeout(`${API_URL}/health`)
      .then(() => setServer('online'))
      .catch(() => setServer('unreachable (it may be waking up)'));
  }, []);

  async function openCamera() {
    const cam = camPerm?.granted ? camPerm : await requestCamPerm();
    const mic = micPerm?.granted ? micPerm : await requestMicPerm();
    if (!cam.granted || !mic.granted) {
      alert('Camera and microphone permissions are needed to record a vlog.');
      return;
    }
    setCameraReady(false);
    setCameraOn(true);
  }

  async function startRecording() {
    if (!cameraRef.current || recording) return;
    setRecording(true);
    try {
      const video = await cameraRef.current.recordAsync({ maxDuration: VLOG_SECONDS });
      if (video?.uri) {
        setVideoUri(video.uri);
        setCameraOn(false);
      }
    } catch (e) {
      alert(`Recording failed: ${e.message}`);
    } finally {
      setRecording(false);
    }
  }

  function stopRecording() {
    cameraRef.current?.stopRecording();
  }

  async function submit() {
    setSubmitting(true);
    // On a retry, keep the same check-in time and only resend the parts that failed.
    const retry = pending && results && Object.values(results).some((v) => v !== 'ok');
    const { ts, sessionId } = retry ? pending : { ts: new Date().toISOString(), sessionId: `${Date.now()}` };
    setPending({ ts, sessionId });
    const out = retry ? { ...results } : { sentiment: '…', gps: '…', vlog: '…' };
    setResults({ ...out });

    const step = async (key, fn) => {
      if (out[key] === 'ok') return;
      try {
        await fn();
        out[key] = 'ok';
      } catch (e) {
        out[key] = e.name === 'AbortError' ? 'timeout' : e.message;
      }
      setResults({ ...out });
    };

    await step('sentiment', () =>
      postJson('/api/sentiments', { mood, ts, device_id: DEVICE_ID, session_id: sessionId })
    );
    await step('gps', async () => {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') throw new Error('location permission denied');
      const pos = await getPosition();
      await postJson('/api/gps', {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        ts,
        device_id: DEVICE_ID,
        session_id: sessionId,
      });
    });
    await step('vlog', () => postVlog(videoUri, ts, sessionId));

    setSubmitting(false);
    if (Object.values(out).every((v) => v === 'ok')) {
      setMood(null);
      setVideoUri(null);
      setPending(null);
    }
  }

  const allOk = results && Object.values(results).every((v) => v === 'ok');
  const canSubmit = mood && videoUri && !submitting;

  if (cameraOn) {
    return (
      <View style={styles.cameraWrap}>
        <CameraView
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          facing="front"
          mode="video"
          onCameraReady={() => setCameraReady(true)}
        />
        <View style={styles.cameraBar}>
          {recording ? (
            <Pressable style={[styles.btn, styles.stop]} onPress={stopRecording}>
              <Text style={styles.btnText}>■ Stop</Text>
            </Pressable>
          ) : (
            <>
              <Pressable style={[styles.btn, styles.ghost]} onPress={() => setCameraOn(false)}>
                <Text style={styles.btnText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={[styles.btn, styles.rec, !cameraReady && styles.disabled]}
                disabled={!cameraReady}
                onPress={startRecording}
              >
                <Text style={styles.btnText}>● Record ({VLOG_SECONDS}s)</Text>
              </Pressable>
            </>
          )}
        </View>
        <StatusBar style="light" />
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>EmoGo</Text>
      <Text style={styles.sub}>Emotion on the Go · experience sampling</Text>

      <View style={styles.card}>
        <Text style={styles.h2}>1. How are you feeling right now?</Text>
        <View style={styles.moodRow}>
          {MOODS.map((m) => (
            <Pressable
              key={m.value}
              onPress={() => setMood(m.value)}
              style={[styles.mood, mood === m.value && styles.moodOn]}
            >
              <Text style={styles.emoji}>{m.emoji}</Text>
              <Text style={styles.moodLabel}>{m.value}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={styles.hint}>
          {mood ? `Selected: ${mood} – ${MOODS[mood - 1].label}` : '1 = very bad, 5 = very good'}
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.h2}>2. Record a short vlog</Text>
        <Text style={styles.hint}>Say a few words about how you feel (up to {VLOG_SECONDS} s).</Text>
        <Pressable style={[styles.btn, styles.primary]} onPress={openCamera}>
          <Text style={styles.btnText}>{videoUri ? '✓ Recorded – retake' : 'Open camera'}</Text>
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.h2}>3. Submit</Text>
        <Text style={styles.hint}>Your GPS location is attached automatically.</Text>
        <Pressable
          style={[styles.btn, styles.primary, !canSubmit && styles.disabled]}
          disabled={!canSubmit}
          onPress={submit}
        >
          {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>Submit check-in</Text>}
        </Pressable>
        {results && (
          <View style={{ marginTop: 10 }}>
            {Object.entries(results).map(([k, v]) => (
              <Text key={k} style={[styles.result, v === 'ok' ? styles.ok : v === '…' ? null : styles.err]}>
                {k}: {v === 'ok' ? '✓ saved' : v}
              </Text>
            ))}
            {allOk && <Text style={styles.ok}>Thanks! Check-in saved.</Text>}
            {!allOk && !submitting && (
              <Text style={styles.hint}>Something failed – your answers are kept, tap Submit again.</Text>
            )}
          </View>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.h2}>Status</Text>
        <Text style={styles.hint}>Server: {server}</Text>
        <Text style={styles.hint}>
          Daily reminders:{' '}
          {remindersOn === null
            ? '…'
            : remindersOn
              ? REMINDERS.map((r) => `${pad(r.hour)}:${pad(r.minute)}`).join(', ')
              : 'off (notification permission denied)'}
        </Text>
        <Pressable style={[styles.btn, styles.ghostDark]} onPress={() => Linking.openURL(`${API_URL}/export`)}>
          <Text style={styles.btnText}>View collected data</Text>
        </Pressable>
      </View>
      <StatusBar style="auto" />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, paddingTop: 60, backgroundColor: '#f6f7fb', flexGrow: 1 },
  title: { fontSize: 34, fontWeight: 'bold', color: '#1e293b' },
  sub: { color: '#64748b', marginBottom: 16 },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 16, marginBottom: 14, elevation: 1 },
  h2: { fontSize: 17, fontWeight: '600', marginBottom: 8, color: '#1e293b' },
  hint: { color: '#64748b', marginVertical: 4 },
  moodRow: { flexDirection: 'row', justifyContent: 'space-between' },
  mood: { alignItems: 'center', padding: 8, borderRadius: 10, borderWidth: 2, borderColor: 'transparent' },
  moodOn: { borderColor: '#2563eb', backgroundColor: '#eff6ff' },
  emoji: { fontSize: 32 },
  moodLabel: { color: '#475569' },
  btn: { paddingVertical: 12, paddingHorizontal: 18, borderRadius: 8, alignItems: 'center', marginTop: 8 },
  btnText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  primary: { backgroundColor: '#2563eb' },
  ghostDark: { backgroundColor: '#64748b' },
  disabled: { opacity: 0.4 },
  result: { fontSize: 15 },
  ok: { color: '#16a34a', fontWeight: '600' },
  err: { color: '#dc2626' },
  cameraWrap: { flex: 1, backgroundColor: '#000' },
  cameraBar: {
    position: 'absolute', bottom: 40, left: 0, right: 0,
    flexDirection: 'row', justifyContent: 'center', gap: 12,
  },
  rec: { backgroundColor: '#dc2626' },
  stop: { backgroundColor: '#111827' },
  ghost: { backgroundColor: 'rgba(255,255,255,0.25)' },
});
