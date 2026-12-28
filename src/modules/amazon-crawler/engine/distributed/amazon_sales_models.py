"""Snapshots of the Shopify drafts compared in a single Amazon US report."""

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from .coordinator_models import Base, JSON_VALUE


class SalesLink(Base):
    """Product identity survives media and crawler retention."""

    __tablename__ = "amazon_sales_links"
    store: Mapped[str] = mapped_column(String(100), primary_key=True)
    gid: Mapped[str] = mapped_column(String(100), primary_key=True)
    item: Mapped[str] = mapped_column(String(100))
    source: Mapped[str] = mapped_column(String(500))
    parent: Mapped[str | None] = mapped_column(String(10))
    asins: Mapped[list] = mapped_column(JSON_VALUE)
    incomplete: Mapped[bool] = mapped_column(Boolean)


class SalesCollection(Base):
    __tablename__ = "amazon_sales_collections"
    analysis_id: Mapped[str] = mapped_column(ForeignKey("amazon_sales_analysis_jobs.id", ondelete="CASCADE"), primary_key=True)
    active_agent: Mapped[str | None] = mapped_column(String(64), unique=True)
    state: Mapped[dict] = mapped_column(JSON_VALUE)


class SalesAnalysis(Base):
    __tablename__ = "amazon_sales_analysis_jobs"
    __table_args__ = (Index("ix_amazon_sales_store_created", "store", "created"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    store: Mapped[str] = mapped_column(String(100))
    created: Mapped[str] = mapped_column(String(40))
    marketplace: Mapped[str] = mapped_column(String(12), default="US")
    scope: Mapped[dict] = mapped_column(JSON_VALUE)
    total: Mapped[int] = mapped_column(Integer)
    covered: Mapped[int] = mapped_column(Integer, default=0)
    source: Mapped[str | None] = mapped_column(String(20))
    as_of: Mapped[str | None] = mapped_column(String(10))
    imported: Mapped[str | None] = mapped_column(String(40))
    measured: Mapped[str | None] = mapped_column(String(40))


class EtsySalesRow(Base):
    __tablename__ = "etsy_sales_rows"
    __table_args__ = (Index("ix_etsy_listing_measured", "listing_id", "measured"),)
    analysis_id: Mapped[str] = mapped_column(ForeignKey("amazon_sales_analysis_jobs.id", ondelete="CASCADE"), primary_key=True)
    gid: Mapped[str] = mapped_column(String(100), primary_key=True)
    listing_id: Mapped[str | None] = mapped_column(String(20))
    title: Mapped[str] = mapped_column(String(500))
    measured: Mapped[str | None] = mapped_column(String(40))
    metrics: Mapped[dict] = mapped_column(JSON_VALUE, default=dict)


class SalesMetric(Base):
    __tablename__ = "amazon_sales_metrics"
    analysis_id: Mapped[str] = mapped_column(ForeignKey("amazon_sales_analysis_jobs.id", ondelete="CASCADE"), primary_key=True)
    asin: Mapped[str] = mapped_column(String(10), primary_key=True)
    values: Mapped[dict] = mapped_column(JSON_VALUE)


class SalesRanking(Base):
    __tablename__ = "amazon_sales_rankings"
    analysis_id: Mapped[str] = mapped_column(ForeignKey("amazon_sales_analysis_jobs.id", ondelete="CASCADE"), primary_key=True)
    gid: Mapped[str] = mapped_column(String(100), primary_key=True)
    item: Mapped[str] = mapped_column(String(100))
    job_id: Mapped[str | None] = mapped_column(String(40))
    parent_asin: Mapped[str | None] = mapped_column(String(10))
    title: Mapped[str] = mapped_column(String(500))
    source: Mapped[str] = mapped_column(String(500))
    asins: Mapped[list] = mapped_column(JSON_VALUE)
    reason: Mapped[str] = mapped_column(String(20))
    rank: Mapped[int | None] = mapped_column(Integer)
