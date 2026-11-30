package expo.modules.t3localtts

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.ZipInputStream
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext

class T3LocalTtsModule : Module() {
  companion object {
    private val REQUIRED_KOKORO_FILES = listOf(
      "model.int8.onnx",
      "voices.bin",
      "tokens.txt",
      "lexicon-us-en.txt",
      "lexicon-zh.txt",
    )
    private val OPTIONAL_RULE_FSTS = listOf(
      "date-zh.fst",
      "number-zh.fst",
      "phone-zh.fst",
    )
  }

  private val engineExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "T3LocalTtsEngine").apply { isDaemon = true }
  }
  private val engineDispatcher = engineExecutor.asCoroutineDispatcher()
  private val stateLock = Any()

  @Volatile
  private var tts: OfflineTts? = null
  @Volatile
  private var loadedModelId: String? = null
  @Volatile
  private var loadedSampleRate: Int = 24_000
  @Volatile
  private var loadedNumSpeakers: Int = 0

  @Volatile
  private var activeAudioTrack: AudioTrack? = null
  private val activeGeneration = AtomicLong(0L)
  private val downloadCancelled = AtomicBoolean(false)
  @Volatile
  private var activeConnection: HttpURLConnection? = null

  override fun definition() = ModuleDefinition {
    Name("T3LocalTts")

    Events("onDownloadProgress")

    Function("isAvailable") {
      true
    }

    AsyncFunction("getModelStatus").Coroutine { modelId: String ->
      withContext(Dispatchers.IO) {
        val dir = modelDirectory(modelId)
        val status = inspectModelDirectory(dir)
        val isLoaded = synchronized(stateLock) { tts != null && loadedModelId == modelId }
        mapOf(
          "modelId" to modelId,
          "installed" to status.installed,
          "modelDir" to dir.absolutePath,
          "sizeBytes" to status.sizeBytes.toDouble(),
          "filesCount" to status.filesCount,
          "loaded" to isLoaded,
          "sampleRate" to if (isLoaded) loadedSampleRate else 24_000,
          "numSpeakers" to if (isLoaded) loadedNumSpeakers else 0,
        )
      }
    }

    AsyncFunction("downloadAndInstallModel").Coroutine {
        modelId: String,
        urlString: String,
        expectedSha256: String?,
      ->
      withContext(Dispatchers.IO) {
        downloadCancelled.set(false)
        emitDownloadProgress(modelId, "downloading", 0L, 0L, 0.0)

        val context = requireNotNull(appContext.reactContext)
        val tempZip = File(context.cacheDir, "t3-tts-dl-${UUID.randomUUID()}.zip")
        try {
          downloadFile(modelId, urlString, tempZip)
          if (downloadCancelled.get()) throw CancellationException("下载已取消")

          emitDownloadProgress(modelId, "verifying", 0L, 0L, 0.92)
          val actualSha = computeSha256(tempZip)
          val expected = expectedSha256?.trim()?.lowercase()
          if (!expected.isNullOrEmpty() && actualSha != expected) {
            error("模型文件校验失败（SHA-256 不匹配，请重试下载）")
          }

          emitDownloadProgress(modelId, "extracting", 0L, 0L, 0.95)
          val finalDir = modelDirectory(modelId)
          val stagingDir = File(finalDir.parentFile, "$modelId.staging-${UUID.randomUUID()}")
          try {
            extractZip(tempZip, stagingDir)
            val staged = inspectModelDirectory(stagingDir)
            if (!staged.installed) {
              error("解压后的模型文件不完整")
            }

            if (loadedModelId == modelId) {
              stopPlaybackInternal()
              withContext(engineDispatcher) { destroyEngineLocked() }
            }

            if (finalDir.exists()) {
              finalDir.deleteRecursively()
            }
            if (!stagingDir.renameTo(finalDir)) {
              stagingDir.copyRecursively(finalDir, overwrite = true)
              stagingDir.deleteRecursively()
            }

            val installed = inspectModelDirectory(finalDir)
            emitDownloadProgress(modelId, "ready", installed.sizeBytes, installed.sizeBytes, 1.0)
            mapOf(
              "modelId" to modelId,
              "installed" to installed.installed,
              "modelDir" to finalDir.absolutePath,
              "sizeBytes" to installed.sizeBytes.toDouble(),
              "sha256" to actualSha,
            )
          } finally {
            if (stagingDir.exists()) stagingDir.deleteRecursively()
          }
        } finally {
          if (tempZip.exists()) tempZip.delete()
        }
      }
    }

    AsyncFunction("cancelDownload") {
      downloadCancelled.set(true)
      try {
        activeConnection?.disconnect()
      } catch (_: Throwable) {}
    }

    AsyncFunction("deleteModel").Coroutine { modelId: String ->
      if (loadedModelId == modelId) {
        stopPlaybackInternal()
        withContext(engineDispatcher) { destroyEngineLocked() }
      }
      withContext(Dispatchers.IO) {
        val dir = modelDirectory(modelId)
        if (dir.exists()) {
          dir.deleteRecursively()
        }
      }
    }

    AsyncFunction("loadModel").Coroutine { modelId: String, numThreads: Int? ->
      val dir = modelDirectory(modelId)
      val status = inspectModelDirectory(dir)
      if (!status.installed) {
        error("本机语音模型尚未下载，请先下载模型")
      }
      withContext(engineDispatcher) {
        loadEngineSync(modelId, dir, numThreads)
      }
    }

    AsyncFunction("unloadModel").Coroutine<Unit> {
      stopPlaybackInternal()
      withContext(engineDispatcher) {
        destroyEngineLocked()
      }
    }

    AsyncFunction("speakStream").Coroutine {
        modelId: String,
        text: String,
        speakerId: Int,
        speed: Double,
      ->
      val trimmed = text.trim()
      if (trimmed.isEmpty()) {
        mapOf(
          "durationMs" to 0.0,
          "firstChunkMs" to 0.0,
          "sampleRate" to 24_000,
          "cancelled" to false,
          "rtf" to 0.0,
        )
      } else {
        stopPlaybackInternal()
        val myGen = activeGeneration.incrementAndGet()
        withContext(engineDispatcher) {
          if (tts == null || loadedModelId != modelId) {
            val dir = modelDirectory(modelId)
            val status = inspectModelDirectory(dir)
            if (!status.installed) {
              error("本机语音模型尚未下载，请先下载模型")
            }
            loadEngineSync(modelId, dir, null)
          }
          runStreamingSynthesis(trimmed, speakerId, speed.toFloat(), myGen)
        }
      }
    }

    AsyncFunction("stop") {
      stopPlaybackInternal()
    }

    AsyncFunction("synthesizeToWav").Coroutine {
        modelId: String,
        text: String,
        speakerId: Int,
        speed: Double,
        outputPath: String,
      ->
      withContext(engineDispatcher) {
        if (tts == null || loadedModelId != modelId) {
          val dir = modelDirectory(modelId)
          val status = inspectModelDirectory(dir)
          if (!status.installed) error("本机语音模型尚未下载")
          loadEngineSync(modelId, dir, null)
        }
        val engine = requireNotNull(tts) { "本机语音引擎未加载" }
        val t0 = System.nanoTime()
        val audio = engine.generate(
          text = text,
          sid = max(0, speakerId),
          speed = speed.toFloat().coerceIn(0.5f, 2.0f),
        )
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000.0
        val saved = audio.save(outputPath)
        if (!saved) error("写入本地 WAV 文件失败")
        val sr = audio.sampleRate
        val n = audio.samples.size
        val audioSec = if (sr > 0) n.toDouble() / sr.toDouble() else 0.0
        val rtf = if (audioSec > 0.0) (elapsedMs / 1000.0) / audioSec else 0.0
        mapOf(
          "sampleRate" to sr,
          "numSamples" to n,
          "elapsedMs" to elapsedMs,
          "audioMs" to audioSec * 1000.0,
          "rtf" to rtf,
          "outputPath" to outputPath,
        )
      }
    }

    OnDestroy {
      stopPlaybackInternal()
      try {
        engineExecutor.submit { destroyEngineLocked() }.get()
      } catch (_: Throwable) {}
      engineExecutor.shutdownNow()
    }
  }

  private data class ModelDirStatus(
    val installed: Boolean,
    val sizeBytes: Long,
    val filesCount: Int,
  )

  private fun modelDirectory(modelId: String): File {
    val clean = modelId.trim()
    require(clean.isNotEmpty() && !clean.contains("/") && !clean.contains("..")) {
      "无效的模型标识: $modelId"
    }
    val context = requireNotNull(appContext.reactContext)
    val root = File(context.filesDir, "t3-local-tts")
    if (!root.exists()) root.mkdirs()
    return File(root, clean)
  }

  private fun inspectModelDirectory(dir: File): ModelDirStatus {
    if (!dir.exists() || !dir.isDirectory) {
      return ModelDirStatus(false, 0L, 0)
    }
    for (req in REQUIRED_KOKORO_FILES) {
      if (!File(dir, req).isFile) {
        return ModelDirStatus(false, 0L, 0)
      }
    }
    var total = 0L
    var count = 0
    dir.listFiles()?.forEach { f ->
      if (f.isFile) {
        total += f.length()
        count += 1
      }
    }
    return ModelDirStatus(true, total, count)
  }

  private fun emitDownloadProgress(
    modelId: String,
    phase: String,
    bytesWritten: Long,
    totalBytes: Long,
    progress: Double,
  ) {
    try {
      sendEvent(
        "onDownloadProgress",
        mapOf(
          "modelId" to modelId,
          "phase" to phase,
          "bytesWritten" to bytesWritten.toDouble(),
          "totalBytes" to totalBytes.toDouble(),
          "progress" to progress,
        ),
      )
    } catch (_: Throwable) {}
  }

  private fun downloadFile(modelId: String, urlString: String, target: File) {
    val conn = (URL(urlString).openConnection() as HttpURLConnection).apply {
      connectTimeout = 20_000
      readTimeout = 60_000
      instanceFollowRedirects = true
      requestMethod = "GET"
    }
    activeConnection = conn
    try {
      val code = conn.responseCode
      if (code !in 200..299) {
        error("下载模型失败 (HTTP $code)")
      }
      val total = conn.contentLengthLong
      var written = 0L
      var lastEmit = 0L
      val buf = ByteArray(65_536)
      BufferedInputStream(conn.inputStream).use { input ->
        FileOutputStream(target).use { output ->
          while (true) {
            if (downloadCancelled.get()) throw CancellationException("下载已取消")
            val n = input.read(buf)
            if (n <= 0) break
            output.write(buf, 0, n)
            written += n
            val now = System.currentTimeMillis()
            if (now - lastEmit >= 150L || (total > 0 && written == total)) {
              lastEmit = now
              val frac = if (total > 0) min(0.90, (written.toDouble() / total.toDouble()) * 0.90) else 0.0
              emitDownloadProgress(modelId, "downloading", written, total, frac)
            }
          }
        }
      }
    } finally {
      activeConnection = null
      try {
        conn.disconnect()
      } catch (_: Throwable) {}
    }
  }

  private fun computeSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(262_144)
    FileInputStream(file).use { input ->
      while (true) {
        if (downloadCancelled.get()) throw CancellationException("下载已取消")
        val n = input.read(buf)
        if (n <= 0) break
        digest.update(buf, 0, n)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun extractZip(zipFile: File, destDir: File) {
    destDir.mkdirs()
    val canonicalDest = destDir.canonicalPath
    val buf = ByteArray(65_536)
    ZipInputStream(BufferedInputStream(FileInputStream(zipFile))).use { zis ->
      while (true) {
        if (downloadCancelled.get()) throw CancellationException("下载已取消")
        val entry = zis.nextEntry ?: break
        if (entry.isDirectory) {
          zis.closeEntry()
          continue
        }
        val name = entry.name
        require(!name.startsWith("/") && !name.contains("..")) { "Unsafe ZIP entry: $name" }
        val outFile = File(destDir, name)
        require(outFile.canonicalPath.startsWith(canonicalDest + File.separator)) {
          "ZIP entry escapes destination: $name"
        }
        outFile.parentFile?.mkdirs()
        FileOutputStream(outFile).use { fos ->
          while (true) {
            if (downloadCancelled.get()) throw CancellationException("下载已取消")
            val n = zis.read(buf)
            if (n <= 0) break
            fos.write(buf, 0, n)
          }
        }
        zis.closeEntry()
      }
    }
  }

  private fun loadEngineSync(modelId: String, dir: File, requestedThreads: Int?): Map<String, Any> {
    synchronized(stateLock) {
      if (tts != null && loadedModelId == modelId) {
        return mapOf(
          "modelId" to modelId,
          "sampleRate" to loadedSampleRate,
          "numSpeakers" to loadedNumSpeakers,
        )
      }
    }
    destroyEngineLocked()

    val threads = (requestedThreads ?: max(2, Runtime.getRuntime().availableProcessors() / 2))
      .coerceIn(1, 4)
    val ruleFsts = OPTIONAL_RULE_FSTS
      .map { File(dir, it) }
      .filter { it.isFile }
      .joinToString(",") { it.absolutePath }

    val config = OfflineTtsConfig(
      model = OfflineTtsModelConfig(
        kokoro = OfflineTtsKokoroModelConfig(
          model = File(dir, "model.int8.onnx").absolutePath,
          voices = File(dir, "voices.bin").absolutePath,
          tokens = File(dir, "tokens.txt").absolutePath,
          lexicon = listOf(
            File(dir, "lexicon-us-en.txt").absolutePath,
            File(dir, "lexicon-zh.txt").absolutePath,
          ).joinToString(","),
          lengthScale = 1.0f,
        ),
        numThreads = threads,
        debug = false,
        provider = "cpu",
      ),
      ruleFsts = ruleFsts,
      maxNumSentences = 1,
      silenceScale = 0.2f,
    )

    val created = OfflineTts(assetManager = null, config = config)
    val sr = created.sampleRate().let { if (it > 0) it else 24_000 }
    val spk = created.numSpeakers()
    synchronized(stateLock) {
      tts = created
      loadedModelId = modelId
      loadedSampleRate = sr
      loadedNumSpeakers = spk
    }
    return mapOf(
      "modelId" to modelId,
      "sampleRate" to sr,
      "numSpeakers" to spk,
    )
  }

  private fun destroyEngineLocked() {
    val old = synchronized(stateLock) {
      val prev = tts
      tts = null
      loadedModelId = null
      loadedNumSpeakers = 0
      prev
    }
    try {
      old?.free()
    } catch (_: Throwable) {}
  }

  private fun stopPlaybackInternal() {
    activeGeneration.incrementAndGet()
    val track = activeAudioTrack
    activeAudioTrack = null
    if (track != null) {
      try {
        track.pause()
        track.flush()
        track.stop()
      } catch (_: Throwable) {}
    }
  }

  private fun runStreamingSynthesis(
    text: String,
    speakerId: Int,
    speed: Float,
    generation: Long,
  ): Map<String, Any> {
    val engine = tts ?: error("本机语音模型尚未加载")
    val sampleRate = loadedSampleRate.let { if (it > 0) it else 24_000 }
    if (activeGeneration.get() != generation) {
      return mapOf(
        "durationMs" to 0.0,
        "firstChunkMs" to 0.0,
        "sampleRate" to sampleRate,
        "cancelled" to true,
        "rtf" to 0.0,
      )
    }

    val minBufBytes = AudioTrack.getMinBufferSize(
      sampleRate,
      AudioFormat.CHANNEL_OUT_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    val bufBytes = max(minBufBytes * 2, sampleRate / 2)
    val track = AudioTrack.Builder()
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(sampleRate)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build(),
      )
      .setBufferSizeInBytes(bufBytes)
      .setTransferMode(AudioTrack.MODE_STREAM)
      .build()

    activeAudioTrack = track
    val startNs = System.nanoTime()
    var firstChunkMs = -1.0
    var totalSamples = 0L
    var startedTrack = false
    var cancelled = false

    try {
      val chunkCallback = T3LocalTtsChunkCallback { samples ->
        if (activeGeneration.get() != generation) {
          cancelled = true
          return@T3LocalTtsChunkCallback 0
        }
        if (samples.isEmpty()) return@T3LocalTtsChunkCallback 1
        if (firstChunkMs < 0.0) {
          firstChunkMs = (System.nanoTime() - startNs) / 1_000_000.0
        }
        if (!startedTrack) {
          track.play()
          startedTrack = true
        }
        val pcm16 = ShortArray(samples.size) { i ->
          val clamped = samples[i].coerceIn(-1.0f, 1.0f)
          (clamped * 32767.0f).toInt().toShort()
        }
        var offset = 0
        while (offset < pcm16.size) {
          if (activeGeneration.get() != generation) {
            cancelled = true
            return@T3LocalTtsChunkCallback 0
          }
          val written = track.write(pcm16, offset, pcm16.size - offset, AudioTrack.WRITE_BLOCKING)
          if (written <= 0) {
            cancelled = true
            return@T3LocalTtsChunkCallback 0
          }
          offset += written
        }
        totalSamples += samples.size
        if (activeGeneration.get() != generation) {
          cancelled = true
          0
        } else {
          1
        }
      }
      engine.generateWithCallback(
        text = text,
        sid = max(0, speakerId),
        speed = speed.coerceIn(0.5f, 2.0f),
        callback = chunkCallback,
      )

      val synthElapsedSec = (System.nanoTime() - startNs) / 1_000_000_000.0
      if (!cancelled && startedTrack && activeGeneration.get() == generation) {
        // Wait for remaining buffered PCM frames to drain through hardware before stopping/releasing.
        try {
          track.stop()
          val drainDeadlineNs = System.nanoTime() + 1_500_000_000L
          while (activeGeneration.get() == generation && System.nanoTime() < drainDeadlineNs) {
            val playedFrames = track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
            if (playedFrames >= totalSamples) break
            Thread.sleep(20)
          }
        } catch (_: Throwable) {}
      }
      val audioSec = if (sampleRate > 0) totalSamples.toDouble() / sampleRate.toDouble() else 0.0
      val rtf = if (audioSec > 0.0) synthElapsedSec / audioSec else 0.0
      return mapOf(
        "durationMs" to audioSec * 1000.0,
        "firstChunkMs" to max(0.0, firstChunkMs),
        "sampleRate" to sampleRate,
        "cancelled" to (cancelled || activeGeneration.get() != generation),
        "rtf" to rtf,
      )
    } finally {
      if (activeAudioTrack === track) {
        activeAudioTrack = null
      }
      try {
        track.release()
      } catch (_: Throwable) {}
    }
  }
}

/**
 * Explicit named Function1 implementation kept by consumer-rules.pro so libsherpa-onnx-jni.so's
 * JNI lookup GetMethodID(cls, "invoke", "([F)Ljava/lang/Integer;") is never stripped by R8.
 */
class T3LocalTtsChunkCallback(
  private val onSamples: (FloatArray) -> Int,
) : (FloatArray) -> Int {
  override fun invoke(samples: FloatArray): Int = onSamples(samples)
}
