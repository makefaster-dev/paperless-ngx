import {
  AfterViewInit,
  Component,
  DOCUMENT,
  ElementRef,
  EventEmitter,
  inject,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core'
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs'
import type {
  EventBus,
  PDFFindController,
  PDFLinkService,
  PDFSinglePageViewer,
  PDFViewer,
} from 'pdfjs-dist/web/pdf_viewer.mjs'
import {
  PdfRenderMode,
  PdfZoomLevel,
  PdfZoomScale,
  PngxPdfDocumentProxy,
} from './pdf-viewer.types'

type PdfjsLib = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
type PdfjsViewer = typeof import('pdfjs-dist/web/pdf_viewer.mjs')

// pdfjs is heavy and only needed once a PDF actually renders, so it is
// imported lazily to keep it off the first-load bundle.
let pdfjsModules: Promise<[PdfjsLib, PdfjsViewer]> | undefined

function loadPdfjs(): Promise<[PdfjsLib, PdfjsViewer]> {
  // The viewer module resolves the library from a global that the library
  // module sets on evaluation, so the imports must be sequenced.
  pdfjsModules ??= import('pdfjs-dist/legacy/build/pdf.mjs').then(
    async (lib) => [lib, await import('pdfjs-dist/web/pdf_viewer.mjs')]
  )
  return pdfjsModules
}

@Component({
  selector: 'pngx-pdf-viewer',
  templateUrl: './pdf-viewer.component.html',
  styleUrl: './pdf-viewer.component.scss',
})
export class PngxPdfViewerComponent
  implements AfterViewInit, OnChanges, OnDestroy
{
  private readonly document = inject<Document>(DOCUMENT)

  @Input() src!: string
  @Input() sourceRevision = 0
  @Input() password?: string
  @Input() page?: number
  @Output() pageChange = new EventEmitter<number>()
  @Input() rotation?: number
  @Input() renderMode: PdfRenderMode = PdfRenderMode.All
  @Input() selectable = true
  @Input() searchQuery = ''
  @Input() zoom: PdfZoomLevel = PdfZoomLevel.One
  @Input() zoomScale: PdfZoomScale = PdfZoomScale.PageWidth

  @Output() afterLoadComplete = new EventEmitter<PngxPdfDocumentProxy>()
  @Output() rendered = new EventEmitter<void>()
  @Output() loadError = new EventEmitter<unknown>()

  @ViewChild('container', { static: true })
  private readonly container!: ElementRef<HTMLDivElement>

  @ViewChild('viewer', { static: true })
  private readonly viewer!: ElementRef<HTMLDivElement>

  private hasLoaded = false
  private loadingTask?: PDFDocumentLoadingTask
  private resizeObserver?: ResizeObserver
  private pdf?: PDFDocumentProxy
  private pdfViewer?: PDFViewer | PDFSinglePageViewer
  private hasRenderedPage = false
  private lastFindQuery = ''
  private lastViewerPage?: number
  private viewInitialized = false

  private pdfjsLib?: PdfjsLib
  private pdfjsViewer?: PdfjsViewer
  private eventBus?: EventBus
  private linkService?: PDFLinkService
  private findController?: PDFFindController

  private async ensurePdfjs(): Promise<void> {
    if (this.pdfjsLib && this.pdfjsViewer) {
      return
    }
    const [lib, viewer] = await loadPdfjs()
    if (this.pdfjsLib && this.pdfjsViewer) {
      return
    }
    this.pdfjsLib = lib
    this.pdfjsViewer = viewer
    this.eventBus = new viewer.EventBus()
    this.linkService = new viewer.PDFLinkService({ eventBus: this.eventBus })
    this.findController = new viewer.PDFFindController({
      eventBus: this.eventBus,
      linkService: this.linkService,
      updateMatchesCountOnProgress: false,
    })
  }

  private readonly onPageRendered = () => {
    this.hasRenderedPage = true
    this.dispatchFindIfReady()
    this.rendered.emit()
  }
  private readonly onPagesInit = () => this.applyViewerState()
  private readonly onPageChanging = (evt: { pageNumber: number }) => {
    // Avoid [(page)] two-way binding re-triggers navigation
    this.lastViewerPage = evt.pageNumber
    this.pageChange.emit(evt.pageNumber)
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['src'] || changes['sourceRevision'] || changes['password']) {
      void this.ensurePdfjs().then(() => {
        this.resetViewerState()
        if (this.src) {
          this.loadDocument()
        }
      })
      return
    }

    if (!this.pdfjsLib) {
      // Initial load is still in flight; state is applied once it resolves.
      return
    }

    if (changes['zoomScale']) {
      this.setupResizeObserver()
    }

    if (changes['selectable'] || changes['renderMode']) {
      this.initViewer()
    }

    if (
      changes['page'] ||
      changes['zoom'] ||
      changes['zoomScale'] ||
      changes['rotation']
    ) {
      // Prevent loop with page / scale application see https://github.com/paperless-ngx/paperless-ngx/issues/13404
      this.applyViewerState(
        !!(changes['zoom'] || changes['zoomScale'] || changes['rotation'])
      )
    }

    if (changes['searchQuery']) {
      this.dispatchFindIfReady()
    }
  }

  ngAfterViewInit(): void {
    void this.ensurePdfjs().then(() => {
      this.viewInitialized = true
      this.setupResizeObserver()
      this.initViewer()
      if (!this.hasLoaded) {
        this.loadDocument()
        return
      }
      if (this.pdf) {
        this.applyViewerState()
      }
    })
  }

  ngOnDestroy(): void {
    this.eventBus?.off('pagerendered', this.onPageRendered)
    this.eventBus?.off('pagesinit', this.onPagesInit)
    this.eventBus?.off('pagechanging', this.onPageChanging)
    this.resizeObserver?.disconnect()
    this.loadingTask?.destroy()
    this.pdfViewer?.cleanup()
    this.pdfViewer = undefined
  }

  private resetViewerState(): void {
    this.hasLoaded = false
    this.hasRenderedPage = false
    this.lastFindQuery = ''
    this.lastViewerPage = undefined
    this.loadingTask?.destroy()
    this.loadingTask = undefined
    this.pdf = undefined
    this.linkService?.setDocument(null)
    if (this.pdfViewer) {
      this.pdfViewer.setDocument(null)
      this.pdfViewer.currentPageNumber = 1
    }
  }

  private async loadDocument(): Promise<void> {
    if (this.hasLoaded) {
      return
    }
    if (!this.viewInitialized) {
      // ngAfterViewInit kicks off the load once the view (and pdfjs) is ready.
      return
    }

    this.hasLoaded = true
    this.hasRenderedPage = false
    this.lastFindQuery = ''
    this.loadingTask?.destroy()

    await this.ensurePdfjs()
    const pdfjs = this.pdfjsLib!

    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      'assets/js/pdf.worker.min.mjs',
      this.document.baseURI
    ).toString()
    const initOptions = {
      url: this.src,
      password: this.password,
      withCredentials: true,
      wasmUrl: new URL('assets/wasm/', this.document.baseURI).toString(),
      iccUrl: new URL('assets/iccs/', this.document.baseURI).toString(),
    }
    this.loadingTask = pdfjs.getDocument(initOptions)
    try {
      const pdf = await this.loadingTask.promise
      this.pdf = pdf
      this.linkService!.setDocument(pdf)
      this.findController!.onIsPageVisible = () => true
      this.pdfViewer?.setDocument(pdf)
      this.applyViewerState()
      this.afterLoadComplete.emit(pdf)
    } catch (err) {
      this.loadError.emit(err)
    }
  }

  private setupResizeObserver(): void {
    this.resizeObserver?.disconnect()
    this.resizeObserver = new ResizeObserver(() => {
      this.applyScale()
    })
    this.resizeObserver.observe(this.container.nativeElement)
  }

  private initViewer(): void {
    if (!this.pdfjsLib || !this.pdfjsViewer) {
      return
    }
    this.viewer.nativeElement.innerHTML = ''
    this.pdfViewer?.cleanup()
    this.hasRenderedPage = false
    this.lastFindQuery = ''

    const textLayerMode = this.selectable === false ? 0 : 1
    const options = {
      container: this.container.nativeElement,
      viewer: this.viewer.nativeElement,
      eventBus: this.eventBus!,
      linkService: this.linkService!,
      findController: this.findController!,
      textLayerMode,
      annotationMode: this.pdfjsLib.AnnotationMode.ENABLE,
      enableSelectionRendering: false,
      removePageBorders: true,
    }

    this.pdfViewer =
      this.renderMode === PdfRenderMode.Single
        ? new this.pdfjsViewer.PDFSinglePageViewer(options)
        : new this.pdfjsViewer.PDFViewer(options)
    this.linkService!.setViewer(this.pdfViewer)

    this.eventBus!.off('pagerendered', this.onPageRendered)
    this.eventBus!.off('pagesinit', this.onPagesInit)
    this.eventBus!.off('pagechanging', this.onPageChanging)
    this.eventBus!.on('pagerendered', this.onPageRendered)
    this.eventBus!.on('pagesinit', this.onPagesInit)
    this.eventBus!.on('pagechanging', this.onPageChanging)

    if (this.pdf) {
      this.pdfViewer.setDocument(this.pdf)
      this.applyViewerState()
    }
  }

  private applyViewerState(applyScale = true): void {
    if (!this.pdfViewer) {
      return
    }
    const hasPages = this.pdfViewer.pagesCount > 0
    if (typeof this.rotation === 'number' && hasPages) {
      this.pdfViewer.pagesRotation = this.rotation
    }
    if (
      typeof this.page === 'number' &&
      hasPages &&
      this.page !== this.lastViewerPage
    ) {
      const nextPage = Math.min(
        Math.max(Math.trunc(this.page), 1),
        this.pdfViewer.pagesCount
      )
      if (nextPage !== this.pdfViewer.currentPageNumber) {
        this.pdfViewer.currentPageNumber = nextPage
      }
    }
    if (this.page === this.lastViewerPage) {
      this.lastViewerPage = undefined
    }
    if (hasPages && applyScale) {
      this.applyScale()
    }
    this.dispatchFindIfReady()
  }

  private applyScale(): void {
    if (!this.pdfViewer) {
      return
    }
    if (this.pdfViewer.pagesCount === 0) {
      return
    }
    const zoomFactor = Number(this.zoom) || 1
    this.pdfViewer.currentScaleValue = this.zoomScale
    if (zoomFactor !== 1) {
      this.pdfViewer.currentScale = this.pdfViewer.currentScale * zoomFactor
    }
  }

  private dispatchFindIfReady(): void {
    if (!this.hasRenderedPage) {
      return
    }
    const query = this.searchQuery?.trim()
    if (query === this.lastFindQuery) {
      return
    }
    this.lastFindQuery = query
    this.eventBus?.dispatch('find', {
      query,
      caseSensitive: false,
      highlightAll: query?.length > 0,
      phraseSearch: true,
    })
  }
}
