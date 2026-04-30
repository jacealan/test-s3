/**
 * S3 호환 스토리지 테스트 웹 서버
 * rustfs, MinIO 등 S3 호환 스토리지에 파일 업로드/다운로드/삭제 테스트
 */

// 환경 변수 로드 (.env 파일에서 설정값 읽기)
require('dotenv').config()

// Express 웹 프레임워크
const express = require('express')

// AWS SDK v3 - S3 클라이언트 및 명령어들
const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3')

// 서명된 URL 생성 유틸리티 (파일 다운로드 링크 생성용)
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')

// 파일 업로드 처리 미들웨어 (multipart/form-data)
const multer = require('multer')

// Node.js 기본 path 모듈 (현재 사용 안 함, 추후 확장용)
const path = require('path')

// Express 애플리케이션 인스턴스 생성
const app = express()

// EJS 템플릿 엔진 설정 (HTML 뷰 렌더링)
app.set('view engine', 'ejs')

// 모든 응답에 UTF-8 문자셋 설정 (한글 깨짐 방지)
app.use((req, res, next) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  next()
})

// 정적 파일 서빙 (CSS 등)
app.use(express.static('public'))

// URL-encoded body 파싱 (폼 데이터 처리)
app.use(express.urlencoded({ extended: true }))

/**
 * 한글 파일명 인코딩 수정 함수
 * 
 * 문제 상황: S3 호환 스토리지에서 한글 파일명을 가져올 때
 * NFD(분해형, 예: ᄀ+ᅢ)로 저장되거나,
 * UTF-8 바이트가 Latin-1로 중복 해석되어 깨지는 현상(mojibake) 발생
 * 
 * 처리 순서:
 * 1. NFC 정규화 시도 (NFD → NFC 변환, 예: 개 → 개)
 * 2. 변환되지 않았다면 mojibake 복원 시도 (Latin-1 인코딩을 UTF-8로 재해석)
 * 3. 그래도 안 되면 원본 그대로 반환
 */
function fixKey(key) {
  if (!key) return key

  // 1단계: NFC 정규화 (분해형 한글을 조합형으로 변환)
  const nfc = key.normalize('NFC')
  if (nfc !== key) return nfc

  // 2단계: mojibake 복원 (UTF-8 바이트가 Latin-1로 잘못 해석된 경우)
  try {
    // Latin-1로 해석된 문자열을 바이트 버퍼로 변환
    const buf = Buffer.from(key, 'latin1')
    // 버퍼를 UTF-8 문자열로 다시 해석
    const utf8 = buf.toString('utf8')
    // 한글(자모 + 완성형)이 포함되어 있는지 확인
    if (/[\u1100-\u11FF\uAC00-\uD7AF]/.test(utf8)) {
      // 한글이 포함되어 있으면 NFC 정규화 후 반환
      return utf8.normalize('NFC')
    }
  } catch (e) {}

  // 3단계: 모든 변환 실패 시 원본 반환
  return key
}

/**
 * S3 클라이언트 설정
 * 
 * 환경 변수 설명:
 * - S3_ENDPOINT: S3 호환 스토리지 주소 (예: http://localhost:9000)
 * - S3_REGION: 리전 설정 (기본값: us-east-1)
 * - S3_ACCESS_KEY: 액세스 키
 * - S3_SECRET_KEY: 시크릿 키
 * - S3_FORCE_PATH_STYLE: 경로 스타일 URL 사용 여부 (rustfs, MinIO 등은 true)
 */
const s3Client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || 'us-east-1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
  },
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
})

// 파일 업로드 미들웨어 (메모리 스토리지 사용 - 파일을 메모리에 임시 저장)
const upload = multer({ storage: multer.memoryStorage() })

// 사용할 버킷 이름
const BUCKET = process.env.S3_BUCKET

/**
 * 메인 페이지 - 파일 목록 표시
 * 
 * GET /
 * 
 * 기능:
 * 1. S3 버킷에서 파일 목록 조회 (ListObjectsV2)
 * 2. 각 파일의 서명된 다운로드 URL 생성 (1시간 유효)
 * 3. 한글 파일명 인코딩 수정 (fixKey 함수 사용)
 * 4. EJS 템플릿 렌더링하여 파일 목록 표시
 */
app.get('/', async (req, res) => {
  try {
    // S3 버킷에서 객체 목록 조회
    const data = await s3Client.send(new ListObjectsV2Command({ Bucket: BUCKET }))
    const files = data.Contents || []

    // 각 파일 정보 가공 (한글 파일명 수정 + 서명된 URL 생성)
    const fileList = await Promise.all(files.map(async (file) => {
      // 화면 표시용 파일명 (한글 인코딩 수정)
      const displayKey = fixKey(file.Key)
      // S3 작업용 원본 키 (수정하지 않음)
      const rawKey = file.Key
      // 서명된 다운로드 URL 생성 (1시간 유효)
      const url = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: BUCKET, Key: rawKey }), { expiresIn: 3600 })
      
      return {
        key: displayKey,    // 화면에 표시될 파일명
        rawKey: rawKey,     // S3 작업용 원본 키
        size: file.Size,
        modified: file.LastModified,
        url: url
      }
    }))

    // URL 쿼리 파라미터에서 에러 메시지 추출 (있다면)
    const errorMsg = req.query.error ? decodeURIComponent(req.query.error) : null

    // index.ejs 템플릿 렌더링
    res.render('index', { 
      files: fileList, 
      error: errorMsg, 
      endpoint: process.env.S3_ENDPOINT, 
      bucket: BUCKET 
    })
  } catch (err) {
    // 에러 발생 시 에러 메시지와 함께 페이지 렌더링
    res.render('index', { 
      files: [], 
      error: err.message, 
      endpoint: process.env.S3_ENDPOINT, 
      bucket: BUCKET 
    })
  }
})

/**
 * 파일 업로드 처리
 * 
 * POST /upload
 * 
 * 기능:
 * 1. multipart/form-data로 전송된 파일 수신
 * 2. 한글 파일명 인코딩 수정 (NFC 정규화)
 * 3. S3 버킷에 파일 업로드 (PutObject)
 * 4. Content-Disposition 헤더 설정 (한글 파일명 다운로드 시 정상 표시)
 */
app.post('/upload', upload.single('file'), async (req, res) => {
  try {
    const file = req.file
    if (!file) return res.redirect('/')

    // 한글 파일명 NFC 정규화 (분해형 → 조합형)
    const fileName = fixKey(file.originalname)

    // S3에 파일 업로드
    await s3Client.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: fileName,
      Body: file.buffer,
      ContentType: file.mimetype,
      // 한글 파일명이 포함된 Content-Disposition 설정 (RFC 5987 표준)
      ContentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    }))

    // 업로드 성공 시 메인 페이지로 리다이렉트
    res.redirect('/')
  } catch (err) {
    // 에러 발생 시 에러 메시지를 URL 파라미터로 전달
    res.redirect('/?error=' + encodeURIComponent(err.message))
  }
})

/**
 * 파일 내용 보기
 * 
 * GET /view/:key
 * 
 * 기능:
 * 1. 서명된 URL로 파일 내용 조회
 * 2. 텍스트 파일인 경우 내용 표시
 * 3. 바이너리 파일인 경우 다운로드 링크 제공
 * 4. 한글 파일명 정상 표시
 */
app.get('/view/:key', async (req, res) => {
  try {
    // URL에서 파일 키 추출 및 디코딩
    const rawKey = decodeURIComponent(req.params.key)
    // 화면 표시용 파일명 (한글 인코딩 수정)
    const displayKey = fixKey(rawKey)

    // S3에서 파일 객체 조회
    const data = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET, Key: rawKey }))

    // 파일 내용을 문자열로 변환
    const content = await data.Body.transformToString()

    // 서명된 다운로드 URL 생성
    const url = await getSignedUrl(s3Client, new GetObjectCommand({ Bucket: BUCKET, Key: rawKey }), { expiresIn: 3600 })

    // view.ejs 템플릿 렌더링
    res.render('view', { 
      key: displayKey, 
      content, 
      url, 
      contentType: data.ContentType 
    })
  } catch (err) {
    // 에러 발생 시 메인 페이지로 리다이렉트 (에러 메시지 전달)
    res.redirect('/?error=' + encodeURIComponent(err.message))
  }
})

/**
 * 파일 삭제 처리
 * 
 * POST /delete/:key
 * 
 * 기능:
 * 1. 삭제할 파일 키 추출
 * 2. S3 버킷에서 파일 삭제 (DeleteObject)
 */
app.post('/delete/:key', async (req, res) => {
  try {
    // URL에서 파일 키 추출 및 디코딩
    const key = decodeURIComponent(req.params.key)
    
    // S3에서 파일 삭제
    await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
    
    // 삭제 성공 시 메인 페이지로 리다이렉트
    res.redirect('/')
  } catch (err) {
    // 에러 발생 시 에러 메시지를 URL 파라미터로 전달
    res.redirect('/?error=' + encodeURIComponent(err.message))
  }
})

// 서버 시작
const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`S3 호환 스토리지 테스트 서버가 실행 중입니다: http://localhost:${PORT}`)
})
