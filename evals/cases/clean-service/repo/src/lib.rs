use std::num::NonZeroUsize;
use std::time::{Duration, Instant};

use lru::LruCache;
use parking_lot::Mutex;

const SHARDS: usize = 16;

/// Sessions by token, for about 50,000 lookups a second.
pub struct SessionStore {
    shards: Vec<Mutex<LruCache<String, Session>>>,
    ttl: Duration,
}

#[derive(Clone)]
pub struct Session {
    pub user_id: u64,
    created: Instant,
}

impl SessionStore {
    pub fn new(capacity: NonZeroUsize, ttl: Duration) -> Self {
        let per_shard = NonZeroUsize::new(capacity.get().div_ceil(SHARDS)).unwrap_or(NonZeroUsize::MIN);
        let shards = (0..SHARDS).map(|_| Mutex::new(LruCache::new(per_shard))).collect();
        Self { shards, ttl }
    }

    fn shard(&self, token: &str) -> &Mutex<LruCache<String, Session>> {
        use std::hash::{BuildHasher, RandomState};
        static STATE: std::sync::OnceLock<RandomState> = std::sync::OnceLock::new();
        let hash = STATE.get_or_init(RandomState::new).hash_one(token);
        &self.shards[hash as usize % SHARDS]
    }

    pub fn get(&self, token: &str) -> Option<u64> {
        let mut shard = self.shard(token).lock();
        let session = shard.get(token)?;
        if session.created.elapsed() < self.ttl {
            return Some(session.user_id);
        }
        shard.pop(token);
        None
    }

    pub fn put(&self, token: String, user_id: u64) {
        let session = Session { user_id, created: Instant::now() };
        self.shard(&token).lock().put(token, session);
    }
}
