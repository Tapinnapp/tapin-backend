importScripts('https://www.gstatic.com/firebasejs/12.16.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.16.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyDvBuS8_zs8oiLK14hJQPHuJ1PVdaC45xo",
  authDomain: "tapin-defb9.firebaseapp.com",
  projectId: "tapin-defb9",
  storageBucket: "tapin-defb9.firebasestorage.app",
  messagingSenderId: "405333373640",
  appId: "1:405333373640:web:14a7ccc72341f2542febfd"
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage(function(payload) {
  console.log('Background message received:', payload);
  const { title, body } = payload.notification;
  self.registration.showNotification(title, {
    body: body,
    icon: '/icon.png',
    badge: '/icon.png',
    vibrate: [200, 100, 200, 100, 200],
    tag: 'tapin-call',
    requireInteraction: true
  });
});
